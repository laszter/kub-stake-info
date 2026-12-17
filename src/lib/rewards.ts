import { cache } from "react";
import { unstable_cache } from "next/cache";
import {
  BaseError,
  createPublicClient,
  formatEther,
  http,
  parseAbiItem,
  ResponseBodyTooLargeError,
} from "viem";
import type { GetLogsReturnType } from "viem";
import {
  bucketIndexForBlock,
  createCachedTimestampReader,
  findFirstBlockAtOrAfter,
  resolveBoundedHourlyBoundaries,
  type BlockPoint,
} from "./blocks";
import { kubChain, publicClient } from "./chain";
import { STAKE_MANAGER_V2_ADDRESS } from "./contract";

/* ── Realised reward rates from `DistributeRewards` logs ─────────────────────

   The contracts expose only *lifetime* accrued balances, so nothing on-chain
   answers "what did this node pay out lately". The event log does: every payout
   emits `DistributeRewards` on StakeManagerV2 with the full split, so summing a
   fixed window of logs gives a rate that was actually earned rather than one
   projected from a rate card.

   This module deliberately imports no `staking.ts`: that module reads the
   storage contract and would eventually want a rate itself, so rewards stay a
   leaf that takes primitives (ids + stake) and returns numbers.
   ────────────────────────────────────────────────────────────────────────── */

/**
 * A private client for log scanning — the shared `publicClient` in `chain.ts`
 * cannot be used here and must not be changed to suit us.
 *
 * That client sets `http(undefined, { batch: true })`, which coalesces
 * concurrent JSON-RPC calls into one HTTP POST. That is right for the many tiny
 * `eth_call`s the rest of the app makes, but fatal for `eth_getLogs`: the
 * batched *responses* are concatenated into a single body, and a week of
 * network-wide payouts (91k+ logs) blows past viem's 10 MiB body cap — verified,
 * it fails with `ResponseBodyTooLargeError`. With `batch: false` each chunk is
 * its own request and its own body, so only per-chunk size matters.
 */
const logClient = createPublicClient({
  chain: kubChain,
  transport: http(undefined, { batch: false }),
});

/** Window length. 24h was measured and rejected: nodes that are paid in bursts
    (e.g. `0xad7b…`) read 0.000% over 24h but 0.340% over 7d, so the short window
    reports healthy nodes as dead. 7d is long enough to catch every live node at
    least once and short enough to still reflect a recent commission change. */
const WINDOW_DAYS = 7;

/** Fixed UTC slot granularity for incremental caching: 28 completed 6h slots
    hold immutable history (cached 8 days), while a single active tail covers
    the live 0–6h slice up to the chain head (refreshed every 5 minutes). */
const SLOT_HOURS = 6;
const SLOT_SECONDS = SLOT_HOURS * 3600; // 21_600
const COMPLETED_SLOTS = (WINDOW_DAYS * 24) / SLOT_HOURS; // 28

/** Wait 2 minutes past a UTC hour or 6h boundary before freezing it, avoiding
    reorg edge risk and partial-hour dips at `:00`. */
const FINALITY_BUFFER_S = 120;

/** Minimum `eth_getLogs` calls per full-window scan (public helper default). */
const MIN_CHUNKS = 28;

/** Hard block-span cap per `eth_getLogs` call. Geth v2.5.0 (Zurich) rejects
    ranges above 30,000 blocks with `-32012`; 15,000 leaves 2x headroom, meaning
    each 6h slot takes 1 chunk at 3s blocks and at most 2 chunks at 1s blocks. */
const MAX_CHUNK_BLOCKS = 15_000;

/** Chunks in flight per 6h slot. */
const SLOT_CHUNK_CONCURRENCY = 2;

/** Completed slots fetched in parallel during cold cache warmup. */
const SLOT_CONCURRENCY = 3;

/** Only slots whose end is within 30h of head need 6 inner hourly boundaries
    for the 24h chart; older cold-start slots skip inner boundary lookups. */
const HOURLY_RETENTION_S = 30 * 3600;

/** How many times `fetchChunk` may halve a range that came back over a body or
    RPC range cap. Six levels cut 15k blocks down to ~234 blocks. Bounded so a
    range that fails for some other reason can't fan out without limit. */
const MAX_SPLIT_DEPTH = 6;

/** Hourly buckets kept for the per-node payout chart. */
const SERIES_HOURS = 24;

const COMPLETED_SLOT_TTL_S = 8 * 86_400;
const ACTIVE_TAIL_TTL_S = 300;

/** Start timestamp (unix seconds) of the current active tail slot for `headSec`,
    respecting `FINALITY_BUFFER_S` so a just-crossed boundary finishes settling. */
export function slotStartFor(headSec: number): number {
  return Math.floor((headSec - FINALITY_BUFFER_S) / SLOT_SECONDS) * SLOT_SECONDS;
}

/** Exclusive end timestamp (unix seconds) of the 24 completed UTC hours plotted
    on the chart for `headSec`, respecting `FINALITY_BUFFER_S`. */
export function chartEndFor(headSec: number): number {
  return Math.floor((headSec - FINALITY_BUFFER_S) / 3600) * 3600;
}

/**
 * Split `[fromBlock, toBlock]` (inclusive) into gapless, overlap-free chunks
 * respecting both `minChunks` and `maxChunkBlocks`.
 */
export function planLogChunks(
  fromBlock: number,
  toBlock: number,
  minChunks = MIN_CHUNKS,
  maxChunkBlocks = MAX_CHUNK_BLOCKS,
): { start: number; end: number }[] {
  if (toBlock < fromBlock) return [];
  const totalBlocks = toBlock - fromBlock + 1;
  const count = Math.min(
    totalBlocks,
    Math.max(minChunks, Math.ceil(totalBlocks / maxChunkBlocks)),
  );
  return Array.from({ length: count }, (_, i) => ({
    start: fromBlock + Math.floor((i * totalBlocks) / count),
    end:
      i === count - 1
        ? toBlock
        : fromBlock + Math.floor(((i + 1) * totalBlocks) / count) - 1,
  }));
}

/**
 * The event signature is written out rather than pulled from
 * `stakeManagerV2Abi`, which is cast to viem's wide `Abi` type in `contract.ts`.
 * Through that cast viem cannot infer the argument shape, so `log.args` would
 * degrade to `readonly unknown[]` and every field would need an unchecked cast.
 * `parseAbiItem` keeps `args` fully typed. The signature below is a
 * character-for-character match of the ABI entry (verified against
 * `src/lib/abi/stakeManagerV2.json`) — the address still comes from
 * `contract.ts` so there is only one place to change if it is ever redeployed.
 */
const distributeRewardsEvent = parseAbiItem(
  "event DistributeRewards(uint256 indexed validatorId, uint256 totalReward, uint256 validatorReward, uint256 delegatorsReward, uint256 infraCommission, uint256 validatorCommission, uint256 delegatorCommission)",
);

/** Run `tasks` with at most `limit` in flight, preserving result order.
    Copied from `pool` in `src/lib/explorer.ts:203-217` (same reason
    `TopDelegatorsTable.tsx:5` copies `pctOf`): it is not exported there, and
    exporting it would mean editing a file this change has no other business in. */
async function pool<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const idx = next++;
      results[idx] = await tasks[idx]();
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, tasks.length) }, worker),
  );
  return results;
}

/** Logs of one `DistributeRewards` chunk. Spelled out because `fetchChunk` is
    recursive, and TypeScript cannot infer the return type of a function that
    refers to itself. */
type RewardLogs = GetLogsReturnType<
  typeof distributeRewardsEvent,
  [typeof distributeRewardsEvent],
  true
>;

const SPLITTABLE_LOG_MSG =
  /max allowed range|block range|too many results|more than \d+ results|response size exceeded|log response size/i;
const RATE_LIMIT_MSG = /rate limit|too many requests|429/i;

function isRateLimitNode(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const e = node as {
    status?: unknown;
    details?: unknown;
    shortMessage?: unknown;
    message?: unknown;
  };
  if (e.status === 429) return true;
  const text = [e.details, e.shortMessage, e.message]
    .filter((s): s is string => typeof s === "string")
    .join(" ");
  return RATE_LIMIT_MSG.test(text);
}

/** True when `err` (or any cause in its chain) represents an HTTP 429 / RPC
    rate-limit rejection — which must back off rather than split ranges. */
export function isRateLimitError(err: unknown): boolean {
  if (isRateLimitNode(err)) return true;
  return err instanceof BaseError && Boolean(err.walk((e) => isRateLimitNode(e)));
}

function isSplittableNode(node: unknown): boolean {
  if (node instanceof ResponseBodyTooLargeError) return true;
  if (!node || typeof node !== "object") return false;
  const e = node as { code?: unknown; details?: unknown; message?: unknown };
  if (e.code === -32012) return true;
  const text = [e.details, e.message]
    .filter((s): s is string => typeof s === "string")
    .join(" ");
  return SPLITTABLE_LOG_MSG.test(text);
}

/** True when `err` indicates an oversized `eth_getLogs` response or block-range
    cap (such as Geth v2.5.0's `-32012` max allowed range) — deterministic
    failures that halving the block range resolves. Rate-limit errors return
    false so they never fan out recursively. */
export function isSplittableLogError(err: unknown): boolean {
  if (isRateLimitError(err)) return false;
  if (isSplittableNode(err)) return true;
  return err instanceof BaseError && Boolean(err.walk((e) => isSplittableNode(e)));
}

/**
 * One chunk of the window, or null if it could not be read.
 *
 * Two failure modes, deliberately handled differently:
 *
 *  · A transient RPC or 429 rate-limit error is retried in place (with backoff).
 *  · An over-the-body-cap or over-the-range-limit response is *deterministic*:
 *    the identical request produces the identical failure, so retrying it is
 *    guaranteed waste. The range is halved and each half fetched instead.
 *
 * A half that cannot be read makes the whole chunk incomplete, so it is reported
 * lost rather than partially summed; understating a rate is worse than showing
 * none, which is the same call the `failed` guard in the caller makes.
 */
async function fetchChunk(
  start: number,
  end: number,
  depth = 0,
): Promise<RewardLogs | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await logClient.getLogs({
        address: STAKE_MANAGER_V2_ADDRESS,
        event: distributeRewardsEvent,
        fromBlock: BigInt(start),
        toBlock: BigInt(end),
        // strict: only logs whose data decodes fully against the signature are
        // returned, which is also what gives `log.args` non-optional fields —
        // no per-field undefined checks over ~92k logs.
        strict: true,
      });
    } catch (err) {
      if (isSplittableLogError(err)) {
        if (depth >= MAX_SPLIT_DEPTH || end <= start) return null;
        const mid = start + Math.floor((end - start) / 2);
        const [lower, upper] = await Promise.all([
          fetchChunk(start, mid, depth + 1),
          fetchChunk(mid + 1, end, depth + 1),
        ]);
        return lower && upper ? [...lower, ...upper] : null;
      }
      const rateLimited = isRateLimitError(err);
      const maxAttempts = rateLimited ? 3 : 2;
      if (attempt + 1 < maxAttempts) {
        const delay = rateLimited ? 1_500 * (attempt + 1) : 300;
        await new Promise((resolve) => setTimeout(resolve, delay));
      } else {
        return null;
      }
    }
  }
  return null;
}

/** Rewards paid to one validator ID inside the window.
    Every amount is wei as an unsigned decimal string, never a `bigint`:
    `unstable_cache` serialises with `JSON.stringify`, which throws
    `TypeError: Do not know how to serialize a BigInt` — the rejection is
    swallowed as an unhandled one and the entry is never written, so every
    request would silently re-scan a week of logs. `rewardRatesFor` converts
    back on the far side of the cache. */
export type ValidatorRewards = {
  /** Whole payout before any split — owner + delegators + infra. This is what
      the node's own rate is measured from (see `nodeRatePct`). */
  total: string;
  /** `delegatorsReward`: the delegators' share, already net of the pool's cut. */
  delegators: string;
  /** What the node's owner actually receives:
      `validatorReward + validatorCommission + delegatorCommission`.
      `_liquidateRewards` pays the owner all three (commissions are claimed
      together via `claimCommissionRewards`), so `validatorReward` alone would
      under-report a commission-charging pool's own take. On a solo node both
      commissions are 0 and this collapses to `totalReward`.

      Kept because it is the correct answer to "what did the owner earn", but no
      rate is currently derived from it — dividing it by self-stake produces a
      figure that cannot be compared across nodes (see `nodeRatePct`). */
  owner: string;
  /** Number of payout events — 0 means genuinely idle, not an RPC failure. */
  count: number;
  /** Height of the most recent payout; 0 when there was none. */
  lastBlock: number;
  /** Unix-second timestamp of the most recent payout; 0 when there was none or
      it could not be resolved. */
  lastTimestamp: number;
  /** `totalReward` paid inside each of the last `SERIES_HOURS` hours, oldest
      first (index 0 = 24h before the head, index 23 = the past hour). Wei as
      decimal strings for the same `unstable_cache` reason as the fields above.
      Always full length, so a caller can sum two IDs index-by-index without a
      length check. */
  hourly: string[];
};

/** One network-wide scan stitched from 28 cached 6h slots + the live tail.
    Purely JSON-safe. Keyed by validator ID (decimal string) because an
    address can hold several IDs and the log only carries the ID. */
export type NetworkRewards = {
  byId: Record<string, ValidatorRewards>;
  /** Chain head the active tail was anchored to — reference point for ages. */
  headBlock: number;
  /** That head block's own timestamp, unix ms. */
  headTime: number;
  /** Exclusive end timestamp (unix ms) of the 24 completed UTC hours shown on
      the chart (`chartEndSec * 1000`). Reused by `explorer.ts` so both charts
      cut identical UTC hours. */
  chartEndTime: number;
  /** First block of the stitched window (inclusive), resolved by timestamp. */
  fromBlock: number;
  /** `SERIES_HOURS + 1` block boundaries for the 24 completed UTC hours:
      bucket `k` covers `[hourBlocks[k], hourBlocks[k + 1])`, with the final
      sentinel entry marking the first block at or after `chartEndTime`. Empty
      if any of the 24h chart slots could not be loaded. */
  hourBlocks: number[];
  /** Exact seconds covered by the stitched slots + active tail (normally 7–7.25d). */
  windowSeconds: number;
  /** Window length in days (`windowSeconds / 86400`). */
  windowDays: number;
};

/** Immutable 6-hour UTC slot stored in `unstable_cache` for 8 days. */
export type RewardSlot = {
  slotStart: number;
  slotEnd: number;
  fromBlock: number;
  toBlock: number;
  /** Length `SLOT_HOURS + 1` (7): `hourBlocks[h]` is the first block with
      `timestamp >= slotStart + h * 3600`, `hourBlocks[6]` is `toBlock + 1`. */
  hourBlocks: number[];
  byId: Record<string, ValidatorRewards>;
};

/** Live partial 6-hour slot `[slotStart .. headBlock]`, refreshed every 5 minutes. */
export type ActiveRewardTail = {
  headBlock: number;
  headTime: number;
  slotStart: number;
  chartEndSec: number;
  fromBlock: number;
  /** Length `completedHoursInTail + 1` (1..6). */
  hourBlocks: number[];
  byId: Record<string, ValidatorRewards>;
};

export type DecodedRewardLog = {
  args: {
    validatorId: bigint;
    totalReward: bigint;
    validatorReward: bigint;
    delegatorsReward: bigint;
    validatorCommission: bigint;
    delegatorCommission: bigint;
  };
  blockNumber: bigint | null;
  blockTimestamp?: bigint | null;
};

export type AggregatedValidatorSum = {
  total: bigint;
  delegators: bigint;
  owner: bigint;
  count: number;
  lastBlock: number;
  lastTimestamp: number;
  hourly: bigint[];
};

/**
 * Fold decoded `DistributeRewards` logs into per-validator totals and 24h
 * hourly buckets keyed by exact block boundaries (`hourBlocks`).
 */
export function aggregateRewardLogs(
  logs: Iterable<DecodedRewardLog>,
  hourBlocks: readonly number[],
  seriesHours = SERIES_HOURS,
): Map<string, AggregatedValidatorSum> {
  const agg = new Map<string, AggregatedValidatorSum>();
  for (const log of logs) {
    const a = log.args;
    const key = a.validatorId.toString();
    let sum = agg.get(key);
    if (!sum) {
      sum = {
        total: 0n,
        delegators: 0n,
        owner: 0n,
        count: 0,
        lastBlock: 0,
        lastTimestamp: 0,
        hourly: new Array<bigint>(seriesHours).fill(0n),
      };
      agg.set(key, sum);
    }
    sum.total += a.totalReward;
    sum.delegators += a.delegatorsReward;
    sum.owner += a.validatorReward + a.validatorCommission + a.delegatorCommission;
    sum.count++;
    // Pending logs carry a null blockNumber; they have no height to age from.
    const height = log.blockNumber === null ? 0 : Number(log.blockNumber);
    const ts = log.blockTimestamp != null ? Number(log.blockTimestamp) : 0;
    if (height > sum.lastBlock) {
      sum.lastBlock = height;
      sum.lastTimestamp = ts;
    } else if (height === sum.lastBlock && ts > sum.lastTimestamp) {
      sum.lastTimestamp = ts;
    }
    if (height > 0) {
      const idx = bucketIndexForBlock(hourBlocks, height);
      if (idx >= 0 && idx < seriesHours) {
        sum.hourly[idx] += a.totalReward;
      }
    }
  }
  return agg;
}

/**
 * Scan `[fromBlock, toBlock]` (inclusive) and aggregate logs into per-validator
 * totals + hourly buckets. Throws on any incomplete chunk so `unstable_cache`
 * never persists partial results under a long TTL.
 */
async function scanRangeAggregated(
  fromBlock: number,
  toBlock: number,
  getHourBlocks: () => Promise<number[]>,
  seriesHours: number,
): Promise<{ hourBlocks: number[]; byId: Record<string, ValidatorRewards> }> {
  if (toBlock < fromBlock) {
    return { hourBlocks: await getHourBlocks(), byId: {} };
  }

  const chunks = planLogChunks(fromBlock, toBlock, 1, MAX_CHUNK_BLOCKS);
  const tasks = chunks.map(({ start, end }) => () => fetchChunk(start, end));
  const [hourBlocks, parts] = await Promise.all([
    getHourBlocks(),
    pool(tasks, SLOT_CHUNK_CONCURRENCY),
  ]);

  if (parts.some((p) => p === null)) {
    throw new Error(`Incomplete log scan for [${fromBlock}, ${toBlock}]`);
  }

  function* allLogs() {
    for (const part of parts) {
      if (part) yield* part;
    }
  }
  const agg = aggregateRewardLogs(allLogs(), hourBlocks, seriesHours);

  const byId: Record<string, ValidatorRewards> = {};
  for (const [id, sum] of agg) {
    byId[id] = {
      total: sum.total.toString(),
      delegators: sum.delegators.toString(),
      owner: sum.owner.toString(),
      count: sum.count,
      lastBlock: sum.lastBlock,
      lastTimestamp: sum.lastTimestamp,
      hourly: sum.hourly.map((wei) => wei.toString()),
    };
  }

  return { hourBlocks, byId };
}

/**
 * Scan one finalized 6-hour UTC slot `[slotStart, slotStart + 6h)`.
 * Throws if the slot is not yet finalized or if any RPC chunk fails so
 * `unstable_cache` refuses to cache broken data for 8 days.
 */
async function fetchCompletedRewardSlot(slotStart: number): Promise<RewardSlot> {
  const slotEnd = slotStart + SLOT_SECONDS;
  const head = await publicClient.getBlock();
  const headPoint: BlockPoint = {
    number: Number(head.number),
    timestamp: Number(head.timestamp),
  };

  if (headPoint.timestamp < slotEnd + FINALITY_BUFFER_S) {
    throw new Error(`Reward slot ${slotStart} not finalized`);
  }

  const getTs = createCachedTimestampReader(publicClient);
  const bEnd = await findFirstBlockAtOrAfter(getTs, slotEnd, headPoint);
  const bStart = await findFirstBlockAtOrAfter(getTs, slotStart, bEnd);

  const needHourly = headPoint.timestamp - slotEnd <= HOURLY_RETENTION_S;
  const fromBlock = bStart.number;
  const toBlock = bEnd.number - 1;
  const { hourBlocks, byId } = await scanRangeAggregated(
    fromBlock,
    toBlock,
    needHourly
      ? () =>
          resolveBoundedHourlyBoundaries(
            getTs,
            slotStart,
            SLOT_HOURS,
            bStart,
            bEnd,
          )
      : async () => [],
    needHourly ? SLOT_HOURS : 0,
  );

  return { slotStart, slotEnd, fromBlock, toBlock, hourBlocks, byId };
}

/** Top-level `unstable_cache` for completed 6h UTC slots (never nested). */
const getCompletedRewardSlot = unstable_cache(
  fetchCompletedRewardSlot,
  ["rewards-slot-6h", "v2"],
  { revalidate: COMPLETED_SLOT_TTL_S },
);

/**
 * Scan the live active tail `[slotStart .. headBlock]`.
 * Only completed UTC hours inside the tail (`[slotStart .. chartEndSec)`) are
 * bucketed into `hourly`; newer logs still feed 7d totals and `lastTimestamp`.
 */
async function fetchActiveRewardTail(): Promise<ActiveRewardTail> {
  const head = await publicClient.getBlock();
  const headBlock = Number(head.number);
  const headSec = Number(head.timestamp);
  const headTime = headSec * 1000;
  const slotStart = slotStartFor(headSec);
  const chartEndSec = chartEndFor(headSec);
  const completedHoursInTail = Math.max(
    0,
    Math.floor((chartEndSec - slotStart) / 3600),
  );

  const getTs = createCachedTimestampReader(publicClient);
  const headPoint: BlockPoint = { number: headBlock, timestamp: headSec };
  const bStart = await findFirstBlockAtOrAfter(getTs, slotStart, headPoint);

  const getHourBlocks = async () => {
    if (completedHoursInTail === 0) return [bStart.number];
    const bChartEnd = await findFirstBlockAtOrAfter(
      getTs,
      chartEndSec,
      headPoint,
      bStart,
    );
    return resolveBoundedHourlyBoundaries(
      getTs,
      slotStart,
      completedHoursInTail,
      bStart,
      bChartEnd,
    );
  };

  const { hourBlocks, byId } = await scanRangeAggregated(
    bStart.number,
    headBlock,
    getHourBlocks,
    completedHoursInTail,
  );

  return {
    headBlock,
    headTime,
    slotStart,
    chartEndSec,
    fromBlock: bStart.number,
    hourBlocks,
    byId,
  };
}

/** Top-level `unstable_cache` for the live 5-minute active tail (never nested). */
const getActiveRewardTail = unstable_cache(
  fetchActiveRewardTail,
  ["rewards-tail-6h", "v1"],
  { revalidate: ACTIVE_TAIL_TTL_S },
);

async function fetchBlockTimestamp(blockNumber: number): Promise<number> {
  const reader = createCachedTimestampReader(publicClient);
  return reader(blockNumber);
}

/** Immutable single-block timestamp cache used only for pre-Zurich Geth v2.4.0
    where `eth_getLogs` omits `blockTimestamp`. */
const getCachedBlockTimestamp = unstable_cache(
  fetchBlockTimestamp,
  ["block-ts", "v1"],
  { revalidate: COMPLETED_SLOT_TTL_S },
);

/**
 * Stitch 28 completed 6h slots and the active tail into a `NetworkRewards`
 * snapshot. Returns null when more than half of the historical slots failed,
 * and adjusts `windowSeconds` to match only the slots that succeeded so a
 * single transient slot outage never understates APR.
 */
export function assembleNetworkRewards(
  tail: ActiveRewardTail,
  slots: readonly (RewardSlot | null)[],
): NetworkRewards | null {
  const failedSlots = slots.filter((s) => s === null).length;
  if (failedSlots > slots.length / 2) return null;

  const agg = new Map<string, AggregatedValidatorSum>();
  const ensureSum = (id: string): AggregatedValidatorSum => {
    let sum = agg.get(id);
    if (!sum) {
      sum = {
        total: 0n,
        delegators: 0n,
        owner: 0n,
        count: 0,
        lastBlock: 0,
        lastTimestamp: 0,
        hourly: new Array<bigint>(SERIES_HOURS).fill(0n),
      };
      agg.set(id, sum);
    }
    return sum;
  };

  const mergeTotals = (recById: Record<string, ValidatorRewards>) => {
    for (const [id, rec] of Object.entries(recById)) {
      const sum = ensureSum(id);
      sum.total += BigInt(rec.total);
      sum.delegators += BigInt(rec.delegators);
      sum.owner += BigInt(rec.owner);
      sum.count += rec.count;
      if (rec.lastBlock > sum.lastBlock) {
        sum.lastBlock = rec.lastBlock;
        sum.lastTimestamp = rec.lastTimestamp;
      } else if (
        rec.lastBlock === sum.lastBlock &&
        rec.lastTimestamp > sum.lastTimestamp
      ) {
        sum.lastTimestamp = rec.lastTimestamp;
      }
    }
  };

  type HourEntry = {
    blockStart: number;
    blockEnd: number;
    byId: Record<string, ValidatorRewards>;
    offset: number;
  };
  const hourMap = new Map<number, HourEntry>();

  for (const slot of slots) {
    if (!slot) continue;
    mergeTotals(slot.byId);
    if (slot.hourBlocks.length === SLOT_HOURS + 1) {
      for (let h = 0; h < SLOT_HOURS; h++) {
        hourMap.set(slot.slotStart + h * 3600, {
          blockStart: slot.hourBlocks[h],
          blockEnd: slot.hourBlocks[h + 1],
          byId: slot.byId,
          offset: h,
        });
      }
    }
  }

  mergeTotals(tail.byId);
  const tailHours = tail.hourBlocks.length - 1;
  for (let h = 0; h < tailHours; h++) {
    hourMap.set(tail.slotStart + h * 3600, {
      blockStart: tail.hourBlocks[h],
      blockEnd: tail.hourBlocks[h + 1],
      byId: tail.byId,
      offset: h,
    });
  }

  const hourBlocks: number[] = [];
  let hourBlocksComplete = true;
  for (let k = 0; k < SERIES_HOURS; k++) {
    const hourStart = tail.chartEndSec - (SERIES_HOURS - k) * 3600;
    const entry = hourMap.get(hourStart);
    if (!entry) {
      hourBlocksComplete = false;
      continue;
    }
    hourBlocks.push(entry.blockStart);
    for (const [id, rec] of Object.entries(entry.byId)) {
      const amt = BigInt(rec.hourly[entry.offset] ?? "0");
      if (amt > 0n) ensureSum(id).hourly[k] += amt;
    }
  }

  if (hourBlocksComplete) {
    const lastEntry = hourMap.get(tail.chartEndSec - 3600);
    if (lastEntry) {
      hourBlocks.push(lastEntry.blockEnd);
    } else {
      hourBlocksComplete = false;
    }
  }

  const coveredSlotCount = slots.length - failedSlots;
  const headSec = Math.floor(tail.headTime / 1000);
  const windowSeconds =
    coveredSlotCount * SLOT_SECONDS + Math.max(0, headSec - tail.slotStart);
  const firstSlot = slots.find((s): s is RewardSlot => s !== null);
  const fromBlock = firstSlot ? firstSlot.fromBlock : tail.fromBlock;

  const byId: Record<string, ValidatorRewards> = {};
  for (const [id, sum] of agg) {
    byId[id] = {
      total: sum.total.toString(),
      delegators: sum.delegators.toString(),
      owner: sum.owner.toString(),
      count: sum.count,
      lastBlock: sum.lastBlock,
      lastTimestamp: sum.lastTimestamp,
      hourly: sum.hourly.map((wei) => wei.toString()),
    };
  }

  return {
    byId,
    headBlock: tail.headBlock,
    headTime: tail.headTime,
    chartEndTime: tail.chartEndSec * 1000,
    fromBlock,
    hourBlocks:
      hourBlocksComplete && hourBlocks.length === SERIES_HOURS + 1
        ? hourBlocks
        : [],
    windowSeconds,
    windowDays: windowSeconds / 86_400,
  };
}

/**
 * Fetch the network-wide 7-day reward aggregate via React `cache()` (never
 * nested `unstable_cache`). Each of the 28 historical 6h UTC slots is cached
 * independently for 8 days and the active tail for 5 minutes, so a 5-minute
 * refresh only re-scans `[slotStart .. headBlock]`.
 */
export const getNetworkRewards = cache(
  async (): Promise<NetworkRewards | null> => {
    let tail: ActiveRewardTail;
    try {
      tail = await getActiveRewardTail();
    } catch {
      return null;
    }

    const slotStarts = Array.from(
      { length: COMPLETED_SLOTS },
      (_, i) => tail.slotStart - (COMPLETED_SLOTS - i) * SLOT_SECONDS,
    );
    const slots = await pool(
      slotStarts.map(
        (start) => () => getCompletedRewardSlot(start).catch(() => null),
      ),
      SLOT_CONCURRENCY,
    );

    const net = assembleNetworkRewards(tail, slots);
    if (!net) return null;

    // Resolve each validator's single newest `lastBlock` timestamp only when
    // `log.blockTimestamp` was absent (pre-Zurich Geth v2.4.0).
    const missingHeights = new Set<number>();
    for (const r of Object.values(net.byId)) {
      if (r.lastBlock > 0 && r.lastTimestamp === 0) {
        missingHeights.add(r.lastBlock);
      }
    }
    if (missingHeights.size > 0) {
      const heights = [...missingHeights];
      const timestamps = await pool(
        heights.map((h) => () => getCachedBlockTimestamp(h).catch(() => 0)),
        4,
      );
      const tsByHeight = new Map<number, number>(
        heights.map((h, i) => [h, timestamps[i]]),
      );
      for (const r of Object.values(net.byId)) {
        if (r.lastBlock > 0 && r.lastTimestamp === 0) {
          r.lastTimestamp = tsByHeight.get(r.lastBlock) ?? 0;
        }
      }
    }

    return net;
  },
);

/** One node's payout per hour over the last 24h, ready to plot.
    Same field names as `BlocksProducedSeries` in `explorer.ts` so both series
    feed the one chart component without an adapter in between. */
export type RewardSeries = {
  /** KUB paid out in each hourly bucket, oldest first (index 0 = 24h ago).
      Plain numbers, not wei: these are display values feeding an SVG, and a
      per-hour payout is nowhere near the precision `Number` starts losing. */
  values: number[];
  /** Unix-ms start of each bucket, aligned 1:1 with `values`. */
  bucketStarts: number[];
  /** Anchor "now" — the timestamp of the head block the scan ran against. */
  to: number;
};

const HOUR_MS = 3_600_000;

/**
 * Roll a network scan up into one address's hourly payout series.
 *
 * Sums across *every* ID the address holds, index by index, for the same reason
 * `rewardRatesFor` does: several addresses on this chain hold more than one, and
 * charting only the current ID would draw a node as quieter than it is.
 *
 * Returns null only when the chain could not be read. An address that was simply
 * never paid comes back as 24 honest zeroes — the caller must keep telling those
 * two apart, exactly as `hasData` forces it to for the rates.
 */
export function rewardSeriesFor(
  ids: number[],
  net: NetworkRewards | null,
): RewardSeries | null {
  if (!net) return null;

  const wei = new Array<bigint>(SERIES_HOURS).fill(0n);
  for (const id of ids) {
    const r = net.byId[String(id)];
    if (!r) continue; // this ID was simply never paid inside the window
    for (let i = 0; i < SERIES_HOURS; i++) wei[i] += BigInt(r.hourly[i]);
  }

  const endTime = net.chartEndTime ?? net.headTime;
  return {
    values: wei.map((w) => Number(formatEther(w))),
    // Bucket i (oldest first) covers [to - (24-i)h, to - (23-i)h), matching how
    // `explorer.ts` lays out `BlocksProducedSeries` so the two tabs of the chart
    // share one x-axis.
    bucketStarts: Array.from(
      { length: SERIES_HOURS },
      (_, i) => endTime - (SERIES_HOURS - i) * HOUR_MS,
    ),
    to: endTime,
  };
}

/** Annualised, ready-to-display view of one node's realised rewards. */
export type RewardRates = {
  /** What delegators earned, annualised %, or null when the pool has no
      delegated stake (nothing to divide by) or there is no data. */
  delegatorRatePct: number | null;
  /** What the node produced per unit of stake backing it, annualised %: the
      whole payout over the window divided by *total* stake (self + delegated).
      Null when the node has no stake at all or there is no data.

      The denominator is total stake, not the owner's own stake, because
      owner-income ÷ self-stake is not comparable across nodes: commission
      income does not scale with self-stake, so a pool that posts a token
      self-stake explodes to six figures — `0x3c55…` stakes exactly 1 KUB
      against 6.03M delegated and would truthfully read ~116,000%/yr, which
      reads as a broken page rather than a number. Against total stake the
      metric answers "how well does this node convert the stake behind it into
      rewards", which is independent of the fee structure and of how the stake
      is split between owner and delegators. On a solo node `delegatedAmount` is
      0, so this is exactly the owner's own return with no special case. */
  nodeRatePct: number | null;
  /** Seconds since the last payout; null when there was none in the window. */
  lastRewardAgeSec: number | null;
  /** Payout events in the window across all of the address's IDs. */
  rewardCount: number;
  /** False only when the chain could not be read. `hasData: true` with
      `rewardCount: 0` is the meaningful case — a node that really was paid
      nothing all week — and the UI must render the two differently ("—" vs
      "None in 7 days"). */
  hasData: boolean;
};

const NO_DATA: RewardRates = {
  delegatorRatePct: null,
  nodeRatePct: null,
  lastRewardAgeSec: null,
  rewardCount: 0,
  hasData: false,
};

/** Percent-per-year from a windowed payout, computed in bigint up to the last
    step: wei figures are far past `Number`'s safe range, so dividing them as
    numbers first would lose the low digits of a large pool's total. The 1e6
    scale keeps six decimal places of a percent — well beyond the two the UI
    shows — before the single narrowing to `Number`. */
const SCALE = 1_000_000n;
function annualisedPct(
  rewards: bigint,
  stake: bigint,
  windowSeconds: number,
): number | null {
  if (stake <= 0n || windowSeconds <= 0) return null; // no capital or window
  return (
    Number(
      (rewards * 365n * 86_400n * 100n * SCALE) /
        (stake * BigInt(Math.round(windowSeconds))),
    ) / Number(SCALE)
  );
}

/**
 * Roll a network scan up into one address's rates.
 *
 * Two rates, deliberately different denominators:
 *  · `nodeRatePct`      = Σ total      ÷ (selfStake + delegatedAmount)
 *  · `delegatorRatePct` = Σ delegators ÷ delegatedAmount
 * both annualised over `net.windowDays`. The first says how productive the node
 * is per unit of stake behind it; the second says what a delegator actually
 * takes home after the pool's cut — so the gap between them is the fee.
 *
 * Sums across *every* ID the address holds, not just its current one: several
 * addresses on this chain hold more than one (`0x8427…` holds four), and reading
 * only the current ID silently drops the rest of their rewards.
 *
 * Not cached — hence free to take and use `bigint` stakes directly, unlike
 * everything crossing the `getNetworkRewards` boundary.
 */
export function rewardRatesFor(
  input: { ids: number[]; selfStake: bigint; delegatedAmount: bigint },
  net: NetworkRewards | null,
): RewardRates {
  if (!net) return NO_DATA;

  let total = 0n;
  let delegators = 0n;
  let rewardCount = 0;
  let lastTimestamp = 0;
  for (const id of input.ids) {
    const r = net.byId[String(id)];
    if (!r) continue; // this ID was simply never paid inside the window
    total += BigInt(r.total);
    delegators += BigInt(r.delegators);
    rewardCount += r.count;
    if (r.lastTimestamp > lastTimestamp) lastTimestamp = r.lastTimestamp;
  }

  const headSec = Math.floor(net.headTime / 1000);
  const windowSec =
    net.windowSeconds ?? Math.round(net.windowDays * 86_400);
  return {
    delegatorRatePct: annualisedPct(delegators, input.delegatedAmount, windowSec),
    nodeRatePct: annualisedPct(total, input.selfStake + input.delegatedAmount, windowSec),
    // Clamp so minor clock skew between block timestamps can't yield a negative age.
    lastRewardAgeSec:
      lastTimestamp > 0 ? Math.max(0, headSec - lastTimestamp) : null,
    rewardCount,
    hasData: true,
  };
}
