import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcRoot = path.join(root, "src");

// Load the exact shipped TypeScript modules verbatim in Node 24 without duplicating logic.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/cache") {
      return {
        url: "data:text/javascript,export const unstable_cache = (fn) => fn;",
        shortCircuit: true,
      };
    }
    let resolved = null;
    if (specifier.startsWith("@/")) {
      resolved = path.join(srcRoot, specifier.slice(2));
    } else if (
      specifier.startsWith(".") &&
      context.parentURL?.startsWith("file://")
    ) {
      resolved = path.resolve(
        path.dirname(fileURLToPath(context.parentURL)),
        specifier,
      );
    }
    if (resolved) {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        return { url: pathToFileURL(resolved).href, shortCircuit: true };
      }
      if (fs.existsSync(resolved + ".ts")) {
        return { url: pathToFileURL(resolved + ".ts").href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".json")) {
      const json = fs.readFileSync(fileURLToPath(url), "utf8");
      return { format: "module", source: `export default ${json};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const {
  bucketIndexForBlock,
  createCachedTimestampReader,
  findFirstBlockAtOrAfter,
  resolveBoundedHourlyBoundaries,
  resolveHourlyBoundaries,
} = await import("../src/lib/blocks.ts");
const {
  aggregateRewardLogs,
  assembleNetworkRewards,
  chartEndFor,
  isRateLimitError,
  isSplittableLogError,
  planLogChunks,
  rewardRatesFor,
  rewardSeriesFor,
  slotStartFor,
} = await import("../src/lib/rewards.ts");
const { cursorForHour } = await import("../src/lib/explorer.ts");
const {
  BaseError,
  LimitExceededRpcError,
  ResponseBodyTooLargeError,
  RpcRequestError,
} = await import("viem");

const DAY_S = 86_400;
const HOUR_S = 3_600;
const SEVEN_DAYS_S = 7 * DAY_S;
const FORK_BASE_TS = 1_800_000_000;

/**
 * Deterministic synthetic KUB chain: 3s blocks strictly before `forkBlock`,
 * 1s blocks from `forkBlock` onward.
 */
function makeZurichChain({ forkBlock, headBlock, genesisTs = FORK_BASE_TS }) {
  const forkTs = genesisTs + forkBlock * 3;
  function tsOf(blockNum) {
    if (blockNum <= forkBlock) return genesisTs + blockNum * 3;
    return forkTs + (blockNum - forkBlock);
  }
  function blockAtOrAfter(targetTs) {
    if (targetTs <= genesisTs) return 0;
    if (targetTs <= forkTs) return Math.ceil((targetTs - genesisTs) / 3);
    return forkBlock + (targetTs - forkTs);
  }
  let calls = 0;
  const getTs = createCachedTimestampReader({
    async getBlock({ blockNumber }) {
      calls++;
      return { timestamp: BigInt(tsOf(Number(blockNumber))) };
    },
  });
  const head = { number: headBlock, timestamp: tsOf(headBlock) };
  return {
    forkBlock,
    forkTs,
    head,
    tsOf,
    blockAtOrAfter,
    getTs,
    getCallCount: () => calls,
  };
}

function makeLog(validatorId, blockNumber, wei, blockTimestamp = null) {
  return {
    args: {
      validatorId: BigInt(validatorId),
      totalReward: wei,
      validatorReward: wei,
      delegatorsReward: 0n,
      validatorCommission: 0n,
      delegatorCommission: 0n,
    },
    blockNumber: BigInt(blockNumber),
    ...(blockTimestamp !== null ? { blockTimestamp: BigInt(blockTimestamp) } : {}),
  };
}

async function assertExactBoundaries(chain, hourBlocks) {
  assert.equal(hourBlocks.length, 25);
  assert.equal(hourBlocks[24], chain.head.number + 1);
  for (let k = 0; k < 24; k++) {
    const target = chain.head.timestamp - (24 - k) * HOUR_S;
    const b = hourBlocks[k];
    assert.ok(
      chain.tsOf(b) >= target,
      `boundary ${k}: ts(${b})=${chain.tsOf(b)} < target=${target}`,
    );
    if (b > 0) {
      assert.ok(
        chain.tsOf(b - 1) < target,
        `boundary ${k}: ts(${b - 1})=${chain.tsOf(b - 1)} >= target=${target}`,
      );
    }
  }
}

test("1. Pure 3s (pre-Zurich): exact 201,600-block 7d window and 28,800-block 24h grid", async () => {
  const chain = makeZurichChain({ forkBlock: 1_000_000, headBlock: 500_000 });
  const b7d = await findFirstBlockAtOrAfter(
    chain.getTs,
    chain.head.timestamp - SEVEN_DAYS_S,
    chain.head,
  );
  assert.equal(chain.head.number - b7d.number, 201_600);
  assert.equal(chain.head.timestamp - b7d.timestamp, SEVEN_DAYS_S);

  const hourBlocks = await resolveHourlyBoundaries(chain.getTs, chain.head, 24);
  await assertExactBoundaries(chain, hourBlocks);
  assert.equal(chain.head.number - hourBlocks[0], 28_800);

  // Payouts at 23.5h ago (bucket 0), 12h ago (bucket 12), and 300s ago (bucket 23)
  const b23_5 = chain.blockAtOrAfter(chain.head.timestamp - 23.5 * HOUR_S);
  const b12 = chain.blockAtOrAfter(chain.head.timestamp - 12 * HOUR_S);
  const bRecent = chain.head.number - 100; // 300s ago at 3s/blk
  const logs = [
    makeLog(1, b23_5, 10n ** 18n, chain.tsOf(b23_5)),
    makeLog(1, b12, 2n * 10n ** 18n, chain.tsOf(b12)),
    makeLog(1, bRecent, 3n * 10n ** 18n, chain.tsOf(bRecent)),
  ];
  const agg = aggregateRewardLogs(logs, hourBlocks);
  const sum = agg.get("1");
  assert.equal(sum.hourly[0], 10n ** 18n);
  assert.equal(sum.hourly[12], 2n * 10n ** 18n);
  assert.equal(sum.hourly[23], 3n * 10n ** 18n);
  assert.equal(sum.lastTimestamp, chain.tsOf(bRecent));

  const net = {
    byId: {
      "1": {
        total: sum.total.toString(),
        delegators: "0",
        owner: sum.owner.toString(),
        count: sum.count,
        lastBlock: sum.lastBlock,
        lastTimestamp: sum.lastTimestamp,
        hourly: sum.hourly.map((w) => w.toString()),
      },
    },
    headBlock: chain.head.number,
    headTime: chain.head.timestamp * 1000,
    fromBlock: b7d.number,
    hourBlocks,
    windowDays: 7,
  };
  const rates = rewardRatesFor(
    { ids: [1], selfStake: 100n * 10n ** 18n, delegatedAmount: 0n },
    net,
  );
  assert.equal(rates.lastRewardAgeSec, 300);
  assert.equal(cursorForHour(hourBlocks, 0), chain.head.number + 3);
  assert.equal(cursorForHour(hourBlocks, 23), hourBlocks[1] + 2);
});

test("2. Straddling Zurich inside 24h window (fork 12h before head)", async () => {
  // forkBlock = 300_000; 12h at 1s/blk = 43,200 blocks after fork.
  const forkBlock = 300_000;
  const headBlock = forkBlock + 12 * HOUR_S;
  const chain = makeZurichChain({ forkBlock, headBlock });

  const b7d = await findFirstBlockAtOrAfter(
    chain.getTs,
    chain.head.timestamp - SEVEN_DAYS_S,
    chain.head,
  );
  // 6.5 days at 3s (187,200 blks) + 0.5 days at 1s (43,200 blks) = 230,400 blks
  assert.equal(chain.head.number - b7d.number, 230_400);
  assert.equal(chain.head.timestamp - b7d.timestamp, SEVEN_DAYS_S);

  const hourBlocks = await resolveHourlyBoundaries(chain.getTs, chain.head, 24);
  await assertExactBoundaries(chain, hourBlocks);
  // 12h at 3s (14,400 blks) + 12h at 1s (43,200 blks) = 57,600 blks
  assert.equal(chain.head.number - hourBlocks[0], 57_600);
  assert.equal(hourBlocks[12], forkBlock);

  // Place payouts across pre-fork, exact fork, and post-fork hours
  const pre23h5 = chain.blockAtOrAfter(chain.head.timestamp - 23.5 * HOUR_S); // bucket 0
  const pre13h5 = chain.blockAtOrAfter(chain.head.timestamp - 13.5 * HOUR_S); // bucket 10
  const preJustBeforeFork = forkBlock - 1; // 12h + 3s ago -> bucket 11
  const atFork = forkBlock; // 12h ago -> bucket 12
  const post10h5 = chain.blockAtOrAfter(chain.head.timestamp - 10.5 * HOUR_S); // bucket 13
  const post1h5 = chain.blockAtOrAfter(chain.head.timestamp - 1.5 * HOUR_S); // bucket 22
  const atHead = headBlock; // now -> bucket 23

  // Validator 2 only paid 30h ago (pre-fork)
  const pre30h = chain.blockAtOrAfter(chain.head.timestamp - 30 * HOUR_S);
  // Validator 3 holds two IDs: ID 30 paid pre-fork (20h ago), ID 31 paid post-fork (15m ago)
  const pre20h = chain.blockAtOrAfter(chain.head.timestamp - 20 * HOUR_S);
  const post15m = chain.head.number - 900;

  const logs = [
    makeLog(1, pre23h5, 1n * 10n ** 18n, chain.tsOf(pre23h5)),
    makeLog(1, pre13h5, 2n * 10n ** 18n, chain.tsOf(pre13h5)),
    makeLog(1, preJustBeforeFork, 3n * 10n ** 18n, chain.tsOf(preJustBeforeFork)),
    makeLog(1, atFork, 4n * 10n ** 18n, chain.tsOf(atFork)),
    makeLog(1, post10h5, 5n * 10n ** 18n, chain.tsOf(post10h5)),
    makeLog(1, post1h5, 6n * 10n ** 18n, chain.tsOf(post1h5)),
    makeLog(1, atHead, 7n * 10n ** 18n, chain.tsOf(atHead)),
    makeLog(2, pre30h, 10n ** 18n, chain.tsOf(pre30h)),
    makeLog(30, pre20h, 10n ** 18n, chain.tsOf(pre20h)),
    makeLog(31, post15m, 10n ** 18n, chain.tsOf(post15m)),
  ];

  const agg = aggregateRewardLogs(logs, hourBlocks);
  const s1 = agg.get("1");
  assert.equal(s1.hourly[0], 1n * 10n ** 18n);
  assert.equal(s1.hourly[10], 2n * 10n ** 18n);
  assert.equal(s1.hourly[11], 3n * 10n ** 18n);
  assert.equal(s1.hourly[12], 4n * 10n ** 18n);
  assert.equal(s1.hourly[13], 5n * 10n ** 18n);
  assert.equal(s1.hourly[22], 6n * 10n ** 18n);
  assert.equal(s1.hourly[23], 7n * 10n ** 18n);

  const net = {
    byId: Object.fromEntries(
      [...agg.entries()].map(([id, sum]) => [
        id,
        {
          total: sum.total.toString(),
          delegators: "0",
          owner: sum.owner.toString(),
          count: sum.count,
          lastBlock: sum.lastBlock,
          lastTimestamp: sum.lastTimestamp,
          hourly: sum.hourly.map((w) => w.toString()),
        },
      ]),
    ),
    headBlock: chain.head.number,
    headTime: chain.head.timestamp * 1000,
    fromBlock: b7d.number,
    hourBlocks,
    windowDays: 7,
  };

  // Pre-fork only validator: exact 30h age
  const r2 = rewardRatesFor(
    { ids: [2], selfStake: 100n * 10n ** 18n, delegatedAmount: 0n },
    net,
  );
  assert.equal(r2.lastRewardAgeSec, 30 * HOUR_S);

  // Multi-ID across fork: takes the fresher post-fork ID (15m ago)
  const r3 = rewardRatesFor(
    { ids: [30, 31], selfStake: 100n * 10n ** 18n, delegatedAmount: 0n },
    net,
  );
  assert.equal(r3.lastRewardAgeSec, 900);
  assert.equal(r3.rewardCount, 2);

  // Explorer cursors cover both pre-fork (i=13..23) and post-fork (i=0..12)
  for (let i = 0; i < 24; i++) {
    assert.equal(cursorForHour(hourBlocks, i), hourBlocks[24 - i] + 2);
  }
});

test("3. Straddling Zurich inside 7d window only (fork 3 days before head)", async () => {
  const forkBlock = 300_000;
  const headBlock = forkBlock + 3 * DAY_S;
  const chain = makeZurichChain({ forkBlock, headBlock });

  const b7d = await findFirstBlockAtOrAfter(
    chain.getTs,
    chain.head.timestamp - SEVEN_DAYS_S,
    chain.head,
  );
  // 4 days at 3s (115,200 blks) + 3 days at 1s (259,200 blks) = 374,400 blks
  assert.equal(chain.head.number - b7d.number, 374_400);
  assert.equal(chain.head.timestamp - b7d.timestamp, SEVEN_DAYS_S);

  const hourBlocks = await resolveHourlyBoundaries(chain.getTs, chain.head, 24);
  await assertExactBoundaries(chain, hourBlocks);
  assert.equal(chain.head.number - hourBlocks[0], 86_400);

  // Validator paid 5 days ago (pre-fork, 316,800 blocks ago — > old 201,600 cutoff!)
  const pre5d = chain.blockAtOrAfter(chain.head.timestamp - 5 * DAY_S);
  assert.ok(chain.head.number - pre5d > 201_600);
  assert.ok(pre5d >= b7d.number);

  const agg = aggregateRewardLogs(
    [makeLog(7, pre5d, 7n * 10n ** 18n, chain.tsOf(pre5d))],
    hourBlocks,
  );
  const s7 = agg.get("7");
  assert.equal(s7.count, 1);
  assert.ok(s7.hourly.every((v) => v === 0n)); // outside 24h chart, inside 7d APR

  const net = {
    byId: {
      "7": {
        total: s7.total.toString(),
        delegators: "0",
        owner: s7.owner.toString(),
        count: s7.count,
        lastBlock: s7.lastBlock,
        lastTimestamp: s7.lastTimestamp,
        hourly: s7.hourly.map((w) => w.toString()),
      },
    },
    headBlock: chain.head.number,
    headTime: chain.head.timestamp * 1000,
    fromBlock: b7d.number,
    hourBlocks,
    windowDays: 7,
  };
  const r7 = rewardRatesFor(
    { ids: [7], selfStake: 100n * 10n ** 18n, delegatedAmount: 0n },
    net,
  );
  assert.equal(r7.lastRewardAgeSec, 5 * DAY_S);
  assert.equal(r7.nodeRatePct, 365); // 7 / 100 * 365 / 7 * 100 = 365%
});

test("4. Pure 1s (post-Zurich): full 604,800-block 7d window and full 24h buckets", async () => {
  const forkBlock = 100_000;
  const headBlock = forkBlock + 8 * DAY_S;
  const chain = makeZurichChain({ forkBlock, headBlock });

  const b7d = await findFirstBlockAtOrAfter(
    chain.getTs,
    chain.head.timestamp - SEVEN_DAYS_S,
    chain.head,
  );
  assert.equal(chain.head.number - b7d.number, 604_800);
  assert.notEqual(chain.head.number - b7d.number, 201_600);

  const hourBlocks = await resolveHourlyBoundaries(chain.getTs, chain.head, 24);
  await assertExactBoundaries(chain, hourBlocks);
  assert.equal(chain.head.number - hourBlocks[0], 86_400);

  // Payouts across the full 24h range including hours 0..15 (which old 8h bug zeroed)
  const b23_5 = chain.blockAtOrAfter(chain.head.timestamp - 23.5 * HOUR_S); // bucket 0
  const b16_5 = chain.blockAtOrAfter(chain.head.timestamp - 16.5 * HOUR_S); // bucket 7
  const b8_5 = chain.blockAtOrAfter(chain.head.timestamp - 8.5 * HOUR_S); // bucket 15
  const b1_0 = chain.head.number - 3_600; // exact start of bucket 23, 3,600s ago

  const rawLogsWithTs = [
    makeLog(1, b23_5, 1n * 10n ** 18n, chain.tsOf(b23_5)),
    makeLog(1, b16_5, 2n * 10n ** 18n, chain.tsOf(b16_5)),
    makeLog(1, b8_5, 3n * 10n ** 18n, chain.tsOf(b8_5)),
    makeLog(1, b1_0, 4n * 10n ** 18n, chain.tsOf(b1_0)),
  ];
  const rawLogsNoTs = [
    makeLog(1, b23_5, 1n * 10n ** 18n),
    makeLog(1, b16_5, 2n * 10n ** 18n),
    makeLog(1, b8_5, 3n * 10n ** 18n),
    makeLog(1, b1_0, 4n * 10n ** 18n),
  ];

  const aggWithTs = aggregateRewardLogs(rawLogsWithTs, hourBlocks).get("1");
  const aggNoTs = aggregateRewardLogs(rawLogsNoTs, hourBlocks).get("1");

  assert.deepEqual(aggWithTs.hourly, aggNoTs.hourly);
  assert.equal(aggWithTs.lastBlock, aggNoTs.lastBlock);
  assert.equal(aggWithTs.hourly[0], 1n * 10n ** 18n);
  assert.equal(aggWithTs.hourly[7], 2n * 10n ** 18n);
  assert.equal(aggWithTs.hourly[15], 3n * 10n ** 18n);
  assert.equal(aggWithTs.hourly[23], 4n * 10n ** 18n);

  // When log.blockTimestamp is omitted, fallback resolves from getTs(lastBlock)
  const resolvedTs =
    aggNoTs.lastTimestamp || (await chain.getTs(aggNoTs.lastBlock));
  assert.equal(resolvedTs, aggWithTs.lastTimestamp);

  const net = {
    byId: {
      "1": {
        total: aggWithTs.total.toString(),
        delegators: "0",
        owner: aggWithTs.owner.toString(),
        count: aggWithTs.count,
        lastBlock: aggWithTs.lastBlock,
        lastTimestamp: resolvedTs,
        hourly: aggWithTs.hourly.map((w) => w.toString()),
      },
    },
    headBlock: chain.head.number,
    headTime: chain.head.timestamp * 1000,
    fromBlock: b7d.number,
    hourBlocks,
    windowDays: 7,
  };
  const r1 = rewardRatesFor(
    { ids: [1], selfStake: 100n * 10n ** 18n, delegatedAmount: 0n },
    net,
  );
  // 3,600 blocks ago at 1s/block is 3,600s (1h), NOT 10,800s (3h)
  assert.equal(r1.lastRewardAgeSec, 3_600);
  const series = rewardSeriesFor([1], net);
  assert.equal(series.values[0], 1);
  assert.equal(series.values[7], 2);
  assert.equal(series.values[15], 3);
  assert.equal(series.values[23], 4);
});

test("5a. Irregular / missed slots, empty halted hour, and duplicate timestamps", async () => {
  // Build an irregular block timeline with gaps (1s..6s), duplicate timestamps,
  // and a 7,500s halt in the middle so an entire hour has 0 blocks.
  const timestamps = [1_800_000_000];
  for (let b = 1; b <= 30_000; b++) {
    let delta;
    if (b === 15_000) {
      delta = 7_500; // >2h chain halt: creates an empty hour boundary pair
    } else if (b % 250 === 0) {
      delta = 0; // duplicate timestamp on adjacent blocks
    } else {
      delta = 1 + (b % 6); // 1s..6s irregular intervals
    }
    timestamps.push(timestamps[b - 1] + delta);
  }

  const head = { number: 30_000, timestamp: timestamps[30_000] };
  const getTs = createCachedTimestampReader({
    async getBlock({ blockNumber }) {
      return { timestamp: BigInt(timestamps[Number(blockNumber)]) };
    },
  });

  const hourBlocks = await resolveHourlyBoundaries(getTs, head, 24);
  assert.equal(hourBlocks.length, 25);

  // Every boundary must satisfy ts(b) >= target and ts(b-1) < target
  for (let k = 0; k < 24; k++) {
    const target = head.timestamp - (24 - k) * HOUR_S;
    const b = hourBlocks[k];
    assert.ok(timestamps[b] >= target);
    if (b > 0) assert.ok(timestamps[b - 1] < target);
  }

  // Locate the halted empty hour (hourBlocks[emptyK] === hourBlocks[emptyK + 1])
  const emptyIdx = hourBlocks.findIndex(
    (b, k) => k < 23 && b === hourBlocks[k + 1],
  );
  assert.ok(emptyIdx >= 0, "expected at least one empty hour during 7,500s halt");
  const resumeBlock = hourBlocks[emptyIdx];
  // Must map to the active bucket after the empty hour(s), never to an empty bucket
  const mapped = bucketIndexForBlock(hourBlocks, resumeBlock);
  assert.ok(mapped > emptyIdx);
  assert.ok(hourBlocks[mapped] <= resumeBlock);
  assert.ok(resumeBlock < hourBlocks[mapped + 1]);
  assert.equal(bucketIndexForBlock(hourBlocks, hourBlocks[0] - 1), -1);
  assert.equal(bucketIndexForBlock(hourBlocks, head.number + 1), -1);
});

test("5b. Young chain (< 24h old): clamps cleanly to block 0", async () => {
  const chain = makeZurichChain({ forkBlock: 100, headBlock: 5_000 });
  const b7d = await findFirstBlockAtOrAfter(
    chain.getTs,
    chain.head.timestamp - SEVEN_DAYS_S,
    chain.head,
  );
  assert.equal(b7d.number, 0);
  const hourBlocks = await resolveHourlyBoundaries(chain.getTs, chain.head, 24);
  assert.equal(hourBlocks[0], 0);
  assert.equal(hourBlocks[24], 5_001);
});

test("5c. planLogChunks covers ranges cleanly under 15k cap", () => {
  // 1s post-Zurich 7d window (604,800 blocks from 100_000 to 704_800)
  const chunks1s = planLogChunks(100_000, 704_800);
  assert.equal(chunks1s.length, 41);
  assert.equal(chunks1s[0].start, 100_000);
  assert.equal(chunks1s[chunks1s.length - 1].end, 704_800);
  for (let i = 0; i < chunks1s.length; i++) {
    const c = chunks1s[i];
    assert.ok(c.end >= c.start);
    assert.ok(c.end - c.start + 1 <= 15_000);
    if (i > 0) assert.equal(c.start, chunks1s[i - 1].end + 1);
  }

  // 3s pre-Zurich 7d window stays at minChunks = 28
  const chunks3s = planLogChunks(100_000, 301_600);
  assert.equal(chunks3s.length, 28);
  assert.equal(chunks3s[0].start, 100_000);
  assert.equal(chunks3s[27].end, 301_600);

  // Tiny 3-block range produces 3 single-block chunks
  assert.deepEqual(planLogChunks(50, 52), [
    { start: 50, end: 50 },
    { start: 51, end: 51 },
    { start: 52, end: 52 },
  ]);

  // Empty/inverted range
  assert.deepEqual(planLogChunks(10, 9), []);
});

test("5d. isSplittableLogError matches range/body caps and ignores transient faults", () => {
  const bodyCap = new ResponseBodyTooLargeError({ contentLength: 11_000_000, maxContentLength: 10_000_000 });
  assert.equal(isSplittableLogError(bodyCap), true);

  const gethMaxRange = new RpcRequestError({
    body: { method: "eth_getLogs" },
    error: { code: -32012, message: "getLogs request exceeded max allowed range" },
    url: "https://rpc-testnet.bitkubchain.io",
  });
  assert.equal(isSplittableLogError(gethMaxRange), true);

  const limitExceeded = new LimitExceededRpcError(
    new Error("query returned more than 10000 results"),
  );
  assert.equal(isSplittableLogError(limitExceeded), true);

  const wrappedRangeErr = new BaseError("outer failure", {
    cause: gethMaxRange,
  });
  assert.equal(isSplittableLogError(wrappedRangeErr), true);

  const transient503 = new RpcRequestError({
    body: { method: "eth_getLogs" },
    error: { code: -32603, message: "internal server error" },
    url: "https://rpc.bitkubchain.io",
  });
  assert.equal(isSplittableLogError(transient503), false);
  assert.equal(isRateLimitError(transient503), false);
  assert.equal(isSplittableLogError(new Error("fetch failed: timeout")), false);

  // Rate-limit HTTP 429 (-32005 LimitExceededRpcError) must NEVER split!
  const http429Rpc = new RpcRequestError({
    body: { method: "eth_getLogs" },
    error: { code: -32005, message: "Rate limit exceeded" },
    url: "https://rpc.bitkubchain.io",
    status: 429,
  });
  const http429Limit = new LimitExceededRpcError(http429Rpc);
  assert.equal(isRateLimitError(http429Rpc), true);
  assert.equal(isRateLimitError(http429Limit), true);
  assert.equal(isSplittableLogError(http429Rpc), false);
  assert.equal(isSplittableLogError(http429Limit), false);
});

const SLOT_S = 6 * HOUR_S;

/** Helper: build synthetic 28 completed 6h slots + active tail from raw logs. */
async function buildSyntheticSlotsAndTail(chain, logs) {
  const headSec = chain.head.timestamp;
  const activeStart = slotStartFor(headSec);
  const chartEndSec = chartEndFor(headSec);
  const completedHoursInTail = Math.max(
    0,
    Math.floor((chartEndSec - activeStart) / HOUR_S),
  );

  const toById = (agg) =>
    Object.fromEntries(
      [...agg.entries()].map(([id, s]) => [
        id,
        {
          total: s.total.toString(),
          delegators: s.delegators.toString(),
          owner: s.owner.toString(),
          count: s.count,
          lastBlock: s.lastBlock,
          lastTimestamp: s.lastTimestamp,
          hourly: s.hourly.map((w) => w.toString()),
        },
      ]),
    );

  const slots = [];
  for (let i = 0; i < 28; i++) {
    const slotStart = activeStart - (28 - i) * SLOT_S;
    const slotEnd = slotStart + SLOT_S;
    const [bStart, bEnd] = await Promise.all([
      findFirstBlockAtOrAfter(chain.getTs, slotStart, chain.head),
      findFirstBlockAtOrAfter(chain.getTs, slotEnd, chain.head),
    ]);
    const fromBlock = bStart.number;
    const toBlock = bEnd.number - 1;
    const hourBlocks = await resolveBoundedHourlyBoundaries(
      chain.getTs,
      slotStart,
      6,
      bStart,
      bEnd,
    );
    const slotLogs = logs.filter(
      (l) => Number(l.blockNumber) >= fromBlock && Number(l.blockNumber) <= toBlock,
    );
    const agg = aggregateRewardLogs(slotLogs, hourBlocks, 6);
    slots.push({
      slotStart,
      slotEnd,
      fromBlock,
      toBlock,
      hourBlocks,
      byId: toById(agg),
    });
  }

  const bTailStart = await findFirstBlockAtOrAfter(
    chain.getTs,
    activeStart,
    chain.head,
  );
  let tailHourBlocks;
  if (completedHoursInTail === 0) {
    tailHourBlocks = [bTailStart.number];
  } else {
    const bChartEnd = await findFirstBlockAtOrAfter(
      chain.getTs,
      chartEndSec,
      chain.head,
      bTailStart,
    );
    tailHourBlocks = await resolveBoundedHourlyBoundaries(
      chain.getTs,
      activeStart,
      completedHoursInTail,
      bTailStart,
      bChartEnd,
    );
  }
  const tailLogs = logs.filter(
    (l) =>
      Number(l.blockNumber) >= bTailStart.number &&
      Number(l.blockNumber) <= chain.head.number,
  );
  const tailAgg = aggregateRewardLogs(
    tailLogs,
    tailHourBlocks,
    completedHoursInTail,
  );
  const tail = {
    headBlock: chain.head.number,
    headTime: headSec * 1000,
    slotStart: activeStart,
    chartEndSec,
    fromBlock: bTailStart.number,
    hourBlocks: tailHourBlocks,
    byId: toById(tailAgg),
  };

  return { slots, tail };
}

test("6. slotStartFor and chartEndFor enforce 2-minute finality buffer", () => {
  const t1200 = Date.UTC(2027, 0, 14, 12, 0, 0) / 1000;
  const t0600 = Date.UTC(2027, 0, 14, 6, 0, 0) / 1000;
  const t1100 = Date.UTC(2027, 0, 14, 11, 0, 0) / 1000;

  assert.equal(slotStartFor(t1200 + 90), t0600);
  assert.equal(chartEndFor(t1200 + 90), t1100);

  assert.equal(slotStartFor(t1200 + 120), t1200);
  assert.equal(chartEndFor(t1200 + 120), t1200);
});

test("7. 6h slots + active tail are contiguous across mid-slot Zurich fork and preserve live age", async () => {
  // Align genesisTs to UTC midnight so 6h slots fall on clean UTC hours.
  const genesisTs = Date.UTC(2027, 0, 1, 0, 0, 0) / 1000;
  // Fork at 2027-01-14 08:00:00 UTC (midway inside [06:00, 12:00) slot!)
  const forkTsTarget = Date.UTC(2027, 0, 14, 8, 0, 0) / 1000;
  const forkBlock = (forkTsTarget - genesisTs) / 3;
  // Head at 2027-01-14 14:30:00 UTC -> active slot [12:00, 14:30], chartEnd 14:00
  const headOffsetAfterFork = 6.5 * HOUR_S;
  const headBlock = forkBlock + headOffsetAfterFork;
  const chain = makeZurichChain({ forkBlock, headBlock, genesisTs });

  const tsPreChart = Date.UTC(2027, 0, 13, 14, 30, 0) / 1000; // 23.5h before chartEnd -> bucket 0
  const tsMidForkPre = Date.UTC(2027, 0, 14, 7, 30, 0) / 1000; // [07:00, 08:00) 3s -> bucket 17
  const tsExactFork = forkTsTarget; // 08:00 exact fork -> bucket 18
  const tsMidForkPost = Date.UTC(2027, 0, 14, 9, 15, 0) / 1000; // [09:00, 10:00) 1s -> bucket 19
  const tsTailCompleted = Date.UTC(2027, 0, 14, 13, 10, 0) / 1000; // inside tail [13:00, 14:00) -> bucket 23
  const tsTailPartial = Date.UTC(2027, 0, 14, 14, 25, 0) / 1000; // live partial hour (5m ago)

  const bPreChart = chain.blockAtOrAfter(tsPreChart);
  const bMidForkPre = chain.blockAtOrAfter(tsMidForkPre);
  const bExactFork = forkBlock;
  const bMidForkPost = chain.blockAtOrAfter(tsMidForkPost);
  const bTailCompleted = chain.blockAtOrAfter(tsTailCompleted);
  const bTailPartial = chain.blockAtOrAfter(tsTailPartial);

  const logs = [
    makeLog(1, bPreChart, 1n * 10n ** 18n, chain.tsOf(bPreChart)),
    makeLog(1, bMidForkPre, 2n * 10n ** 18n, chain.tsOf(bMidForkPre)),
    makeLog(1, bExactFork, 3n * 10n ** 18n, chain.tsOf(bExactFork)),
    makeLog(1, bMidForkPost, 4n * 10n ** 18n, chain.tsOf(bMidForkPost)),
    makeLog(1, bTailCompleted, 5n * 10n ** 18n, chain.tsOf(bTailCompleted)),
    makeLog(1, bTailPartial, 6n * 10n ** 18n, chain.tsOf(bTailPartial)),
  ];

  const { slots, tail } = await buildSyntheticSlotsAndTail(chain, logs);

  // Zero gaps / overlaps across all 28 slots and active tail
  for (let i = 0; i < slots.length - 1; i++) {
    assert.equal(slots[i].toBlock + 1, slots[i + 1].fromBlock);
  }
  assert.equal(slots[27].toBlock + 1, tail.fromBlock);

  // Find the mixed 3s->1s slot [06:00, 12:00) and verify its 7 hourly boundaries
  const forkSlotStart = Date.UTC(2027, 0, 14, 6, 0, 0) / 1000;
  const mixedSlot = slots.find((s) => s.slotStart === forkSlotStart);
  assert.ok(mixedSlot);
  assert.equal(mixedSlot.hourBlocks.length, 7);
  assert.equal(mixedSlot.hourBlocks[2], forkBlock); // 08:00 UTC

  const net = assembleNetworkRewards(tail, slots);
  assert.ok(net);
  assert.equal(net.hourBlocks.length, 25);
  assert.equal(net.chartEndTime, Date.UTC(2027, 0, 14, 14, 0, 0));
  assert.equal(net.windowSeconds, 28 * SLOT_S + 2.5 * HOUR_S);

  const series = rewardSeriesFor([1], net);
  assert.ok(series);
  assert.equal(series.to, Date.UTC(2027, 0, 14, 14, 0, 0));
  assert.equal(series.bucketStarts[0], Date.UTC(2027, 0, 13, 14, 0, 0));
  assert.equal(series.values[0], 1);
  assert.equal(series.values[17], 2);
  assert.equal(series.values[18], 3);
  assert.equal(series.values[19], 4);
  assert.equal(series.values[23], 5);
  // Live partial-hour payout (6 KUB at 14:25) must NOT leak into completed chart hours
  assert.equal(
    series.values.reduce((a, b) => a + b, 0),
    15,
  );

  // Yet 7d APR and lastRewardAgeSec include ALL 21 KUB up to head (5 min ago)
  const rates = rewardRatesFor(
    { ids: [1], selfStake: 100n * 10n ** 18n, delegatedAmount: 0n },
    net,
  );
  assert.equal(rates.lastRewardAgeSec, 300);
  assert.equal(rates.rewardCount, 6);
  const expectedApr =
    Number(
      (21n * 10n ** 18n * 365n * 86_400n * 100n * 1_000_000n) /
        (100n * 10n ** 18n * BigInt(net.windowSeconds)),
    ) / 1_000_000;
  assert.equal(rates.nodeRatePct, expectedApr);

  // Older cold-start slots (>30h old, e.g. slots[0..22]) skip inner hourly
  // boundaries (`hourBlocks: []`, `hourly: []`); assembleNetworkRewards must
  // still yield the exact 25 hourBlocks and 24 hourly chart buckets.
  const prunedSlots = slots.map((s, idx) =>
    idx <= 22
      ? {
          ...s,
          hourBlocks: [],
          byId: Object.fromEntries(
            Object.entries(s.byId).map(([id, rec]) => [
              id,
              { ...rec, hourly: [] },
            ]),
          ),
        }
      : s,
  );
  const netPruned = assembleNetworkRewards(tail, prunedSlots);
  assert.ok(netPruned);
  assert.deepEqual(netPruned.hourBlocks, net.hourBlocks);
  assert.deepEqual(rewardSeriesFor([1], netPruned), series);
});

test("8. Active tail with completedHoursInTail === 0 (just past slot boundary)", async () => {
  const genesisTs = Date.UTC(2027, 0, 1, 0, 0, 0) / 1000;
  const forkTsTarget = Date.UTC(2027, 0, 10, 0, 0, 0) / 1000;
  const forkBlock = (forkTsTarget - genesisTs) / 3;
  // Head at 2027-01-14 12:02:05 UTC -> slotStart = 12:00, chartEndSec = 12:00 -> 0 hours in tail
  const targetHeadTs = Date.UTC(2027, 0, 14, 12, 2, 5) / 1000;
  const headBlock = forkBlock + (targetHeadTs - forkTsTarget);
  const chain = makeZurichChain({ forkBlock, headBlock, genesisTs });

  const b1130 = chain.blockAtOrAfter(Date.UTC(2027, 0, 14, 11, 30, 0) / 1000);
  const logs = [makeLog(5, b1130, 9n * 10n ** 18n, chain.tsOf(b1130))];
  const { slots, tail } = await buildSyntheticSlotsAndTail(chain, logs);

  assert.equal(tail.hourBlocks.length, 1);
  const net = assembleNetworkRewards(tail, slots);
  assert.ok(net);
  assert.equal(net.hourBlocks.length, 25);
  assert.equal(net.chartEndTime, Date.UTC(2027, 0, 14, 12, 0, 0));

  const series = rewardSeriesFor([5], net);
  assert.equal(series.values[23], 9);
  assert.equal(series.bucketStarts[23], Date.UTC(2027, 0, 14, 11, 0, 0));
});

test("9. Partial slot failure adjusts windowSeconds and >50% failure returns null", async () => {
  const genesisTs = Date.UTC(2027, 0, 1, 0, 0, 0) / 1000;
  const forkBlock = 100_000;
  const targetHeadTs = Date.UTC(2027, 0, 14, 14, 0, 0) / 1000;
  const forkTs = genesisTs + forkBlock * 3;
  const headBlock = forkBlock + (targetHeadTs - forkTs);
  const chain = makeZurichChain({ forkBlock, headBlock, genesisTs });

  // Place 10 KUB in slot 0 and 10 KUB in slot 2
  const bSlot0 = chain.blockAtOrAfter(
    slotStartFor(chain.head.timestamp) - 28 * SLOT_S + 600,
  );
  const bSlot2 = chain.blockAtOrAfter(
    slotStartFor(chain.head.timestamp) - 26 * SLOT_S + 600,
  );
  const logs = [
    makeLog(1, bSlot0, 10n * 10n ** 18n, chain.tsOf(bSlot0)),
    makeLog(1, bSlot2, 10n * 10n ** 18n, chain.tsOf(bSlot2)),
  ];
  const { slots, tail } = await buildSyntheticSlotsAndTail(chain, logs);

  // Drop 1 old slot (outside 24h chart) -> hourBlocks still complete, windowSeconds shrinks by 6h
  const withOneOldDrop = [...slots];
  withOneOldDrop[1] = null;
  const netOldDrop = assembleNetworkRewards(tail, withOneOldDrop);
  assert.ok(netOldDrop);
  assert.equal(netOldDrop.windowSeconds, 27 * SLOT_S + (chain.head.timestamp - tail.slotStart));
  assert.equal(netOldDrop.hourBlocks.length, 25);

  // Drop 1 recent slot (inside 24h chart) -> hourBlocks degrades safely to []
  const withRecentDrop = [...slots];
  withRecentDrop[26] = null;
  const netRecentDrop = assembleNetworkRewards(tail, withRecentDrop);
  assert.ok(netRecentDrop);
  assert.deepEqual(netRecentDrop.hourBlocks, []);

  // Drop > 14 of 28 slots -> full outage (null)
  const mostlyFailed = slots.map((s, idx) => (idx < 15 ? null : s));
  assert.equal(assembleNetworkRewards(tail, mostlyFailed), null);
});
