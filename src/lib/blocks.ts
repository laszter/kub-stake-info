/* ── Timestamp-to-block resolution for variable block times ─────────────────

   Before KUB Chain's Zurich hardfork, blocks landed every 3 seconds; Zurich
   moves the chain to 1 second. Any code that turns wall-clock durations into
   block counts (`days * 86400 / 3`) breaks during and after that transition.

   This zero-import module resolves exact block heights from on-chain block
   timestamps via hybrid clamped interpolation + binary search, so windows and
   hourly buckets stay anchored to wall-clock time across 3s, transition, and
   1s regimes alike.
   ────────────────────────────────────────────────────────────────────────── */

export type BlockPoint = {
  number: number;
  /** Unix timestamp in seconds. */
  timestamp: number;
};

export type BlockTimestampReader = (blockNumber: number) => Promise<number>;

export type MinimalBlockClient = {
  getBlock: (args: { blockNumber: bigint }) => Promise<{ timestamp: bigint }>;
};

const RETRY_DELAY_MS = 250;
const RATE_LIMIT_BASE_DELAY_MS = 1_500;
const RATE_LIMIT_PATTERN = /rate limit|too many requests|429/i;

function isRateLimitErr(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; cur && typeof cur === "object" && depth < 6; depth++) {
    const e = cur as {
      status?: unknown;
      details?: unknown;
      shortMessage?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (e.status === 429) return true;
    const text = [e.details, e.shortMessage, e.message]
      .filter((s): s is string => typeof s === "string")
      .join(" ");
    if (RATE_LIMIT_PATTERN.test(text)) return true;
    cur = e.cause;
  }
  return false;
}

/**
 * Memoize block-timestamp lookups for one scan so overlapping searches share
 * reads, and retry transient or rate-limit RPC errors with backoff before
 * propagating.
 */
export function createCachedTimestampReader(
  client: MinimalBlockClient,
): BlockTimestampReader {
  const cache = new Map<number, Promise<number>>();

  return (blockNumber: number) => {
    const existing = cache.get(blockNumber);
    if (existing) return existing;

    const pending = (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const block = await client.getBlock({
            blockNumber: BigInt(blockNumber),
          });
          return Number(block.timestamp);
        } catch (err) {
          const rateLimited = isRateLimitErr(err);
          const maxAttempts = rateLimited ? 3 : 2;
          if (attempt + 1 < maxAttempts) {
            const delay = rateLimited
              ? RATE_LIMIT_BASE_DELAY_MS * (attempt + 1)
              : RETRY_DELAY_MS;
            await new Promise((resolve) => setTimeout(resolve, delay));
          } else {
            cache.delete(blockNumber);
            throw err;
          }
        }
      }
      throw new Error("Unreachable");
    })();

    cache.set(blockNumber, pending);
    return pending;
  };
}

/**
 * Find the smallest block number `b` in `[minBound?.number ?? 0, head.number]`
 * whose `timestamp >= targetSec`.
 */
export async function findFirstBlockAtOrAfter(
  getTimestamp: BlockTimestampReader,
  targetSec: number,
  head: BlockPoint,
  minBound?: BlockPoint,
): Promise<BlockPoint> {
  if (head.number === 0 || targetSec > head.timestamp) return head;
  if (minBound && minBound.timestamp >= targetSec) return minBound;

  let hi = head;
  let lo: BlockPoint | null = minBound ?? null;

  if (!lo) {
    // Seed step at ~1 blk/s so post-Zurich searches bracket in one probe and
    // pre-Zurich 3s searches double once or twice into [lo, hi].
    let step = Math.max(1, Math.round(head.timestamp - targetSec));
    while (true) {
      const probeNum = Math.max(0, hi.number - step);
      const probeTs = await getTimestamp(probeNum);
      if (probeTs < targetSec) {
        lo = { number: probeNum, timestamp: probeTs };
        break;
      }
      hi = { number: probeNum, timestamp: probeTs };
      if (probeNum === 0) return hi;
      step = Math.max(step * 2, 16);
    }
  }

  let prevSpan = hi.number - lo.number;
  let forceMid = false;

  // Invariant: lo.timestamp < targetSec <= hi.timestamp.
  while (lo.number + 1 < hi.number) {
    const span = hi.number - lo.number;
    let mid: number;
    if (forceMid || span <= 8 || hi.timestamp <= lo.timestamp) {
      mid = lo.number + Math.floor(span / 2);
      forceMid = false;
    } else {
      const frac = (targetSec - lo.timestamp) / (hi.timestamp - lo.timestamp);
      mid = lo.number + Math.round(frac * span);
      if (mid <= lo.number) mid = lo.number + 1;
      if (mid >= hi.number) mid = hi.number - 1;
    }

    const ts = await getTimestamp(mid);
    if (ts < targetSec) {
      lo = { number: mid, timestamp: ts };
    } else {
      hi = { number: mid, timestamp: ts };
    }

    // Fall back to bisection whenever interpolation barely shrinks the span
    // (for example across a 3s → 1s rate kink).
    const nextSpan = hi.number - lo.number;
    if (nextSpan > prevSpan * 0.5) forceMid = true;
    prevSpan = nextSpan;
  }

  return hi;
}

/**
 * Resolve `hours + 1` block boundaries `[H_0, H_1, ..., H_hours]` anchored to
 * `head`, where bucket `k` covers `[H_k, H_{k+1})` and `H_hours = head.number + 1`.
 */
export async function resolveHourlyBoundaries(
  getTimestamp: BlockTimestampReader,
  head: BlockPoint,
  hours = 24,
  b0?: BlockPoint,
): Promise<number[]> {
  const startBound =
    b0 ??
    (await findFirstBlockAtOrAfter(
      getTimestamp,
      head.timestamp - hours * 3600,
      head,
    ));

  const mids = await Promise.all(
    Array.from({ length: hours - 1 }, (_, idx) => {
      const k = idx + 1;
      return findFirstBlockAtOrAfter(
        getTimestamp,
        head.timestamp - (hours - k) * 3600,
        head,
        startBound,
      );
    }),
  );

  return [startBound.number, ...mids.map((m) => m.number), head.number + 1];
}

/**
 * Resolve `hours + 1` hourly block boundaries inside an already-bounded range
 * `[bStart, bEnd]`, where bucket `h` covers `[startSec + h * 3600, startSec + (h + 1) * 3600)`.
 * `bEnd.number` becomes the exclusive upper sentinel `hourBlocks[hours]`.
 */
export async function resolveBoundedHourlyBoundaries(
  getTimestamp: BlockTimestampReader,
  startSec: number,
  hours: number,
  bStart: BlockPoint,
  bEnd: BlockPoint,
): Promise<number[]> {
  if (hours <= 0) return [bStart.number];
  if (hours === 1) return [bStart.number, bEnd.number];

  const mids = await Promise.all(
    Array.from({ length: hours - 1 }, (_, idx) => {
      const h = idx + 1;
      return findFirstBlockAtOrAfter(
        getTimestamp,
        startSec + h * 3600,
        bEnd,
        bStart,
      );
    }),
  );

  return [bStart.number, ...mids.map((m) => m.number), bEnd.number];
}

/**
 * Map a block height onto its bucket index in `hourBlocks` (`0 .. hours - 1`),
 * or `-1` if outside `[hourBlocks[0], hourBlocks[hours])`.
 *
 * Returns the largest `k` with `hourBlocks[k] <= blockNumber`, so an empty hour
 * where `hourBlocks[k] === hourBlocks[k + 1]` skips straight to the active bucket.
 */
export function bucketIndexForBlock(
  hourBlocks: readonly number[],
  blockNumber: number,
): number {
  const hours = hourBlocks.length - 1;
  if (hours <= 0 || blockNumber < hourBlocks[0] || blockNumber >= hourBlocks[hours]) {
    return -1;
  }

  let lo = 0;
  let hi = hours - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (hourBlocks[mid] <= blockNumber) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}
