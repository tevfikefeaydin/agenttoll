import { decodeEventLog, parseAbiItem, toEventSelector } from "viem";
import { cached } from "./cache.js";
import { optionalInt, optionalBoolean } from "./params.js";
import { baseRpc } from "./sources.js";

/**
 * Pools read straight off Base, seconds after they exist.
 *
 * Everything else here goes through an indexer, which costs minutes. This
 * reads the chain's own pool-creation log, so a token shows up about a block
 * after it is born — and the token address is right there, ready for
 * /api/base/safety.
 *
 * Scope is Uniswap v4 on purpose. Measuring the window showed v4 carrying the
 * clear majority of new Base pools (16 of 19 in a 10-minute sample), and the
 * v4 log gives one uniform way to answer "did anyone actually fund this".
 * v2/v3/Aerodrome pools still arrive in /api/base/radar minutes later.
 */

const POOL_MANAGER = "0x498581ff718922c3f8e6a244956af099b2652b2b";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const INITIALIZE = parseAbiItem(
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
);
const MODIFY_LIQUIDITY = parseAbiItem(
  "event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)",
);

/** One cached read covers the widest window, then each caller slices it. */
const WINDOW_MINUTES = 60;
/** Base cut its block time from 2s to 0.2s in November 2026, so it is measured over this many blocks. */
const INTERVAL_BLOCKS = 18_000;
/** A head older than this comes from a node that has fallen behind. */
const MAX_HEAD_AGE_MS = 60_000;
/** The range and concurrency stats.ts measured as safe on public RPCs. */
const LOG_CHUNK = 2_000;
const LOG_LANES = 3;
const DEFAULT_MINUTES = 10;
const MAX_MINUTES = 60;
const DEFAULT_LIMIT = 15;
/** v4 marks a dynamic-fee pool with this flag rather than a fee in bps. */
const DYNAMIC_FEE_FLAG = 0x800000;

/** The sides an agent is not shopping for: everything else is "the token". */
const QUOTES: Record<string, string> = {
  "0x0000000000000000000000000000000000000000": "ETH",
  "0x4200000000000000000000000000000000000006": "WETH",
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": "USDC",
  "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2": "USDT",
  "0x50c5725949a6f0c72e6c4a641f24049a917db0cb": "DAI",
};

interface RawLog {
  data: `0x${string}`;
  topics: [`0x${string}`, ...`0x${string}`[]];
  blockNumber: `0x${string}`;
  transactionHash: `0x${string}`;
}

interface FreshPool {
  poolId: string;
  protocol: "uniswap-v4";
  /** The side being launched, or null when the pair is genuinely ambiguous. */
  token: string | null;
  tokenBasis: "quote-asset" | "inferred-from-frequency" | "ambiguous" | "both-quotes";
  pair: [string, string];
  quote: string | null;
  quoteSymbol: string | null;
  block: number;
  createdAt: string;
  ageSeconds: number;
  funded: boolean;
  /** The transaction that opened the pool, so the line below can be checked. */
  launchTx: string;
  /** The wallet that sent it, or null if unreadable. */
  launchedBy: string | null;
  hook: string;
  hookPools: number;
  feeMode: "dynamic" | "static";
  feeBps: number | null;
}

interface Window {
  pools: FreshPool[];
  headBlock: number;
  fromBlock: number;
  at: string;
}

const hex = (n: number | bigint) => `0x${BigInt(n).toString(16)}`;

/**
 * Who sent the transaction that opened each pool.
 *
 * No indexer can answer this for a token minutes old — it has not been indexed
 * yet, which is why /api/base/safety leaves the deployer unchecked on most of
 * what this endpoint surfaces. The chain can: the Initialize log carries its
 * own transaction hash, and that transaction has a sender. For a launchpad
 * pool that sender is the person who pressed the button rather than the
 * factory contract, which is the more telling of the two.
 *
 * A transaction's sender never changes, so answers are kept for the life of
 * the instance: the hour-long window holds hundreds of pools, and the same
 * ones are asked for again every time the window refreshes.
 */
const senderCache = new Map<string, string>();
const SENDER_CACHE_MAX = 2_000;

async function sendersOf(hashes: string[]): Promise<Map<string, string>> {
  const senders = new Map<string, string>();
  const BATCH = 6; // quick enough, small enough not to trip a public RPC

  const missing: string[] = [];
  for (const h of hashes) {
    const known = senderCache.get(h);
    if (known) senders.set(h, known);
    else if (!missing.includes(h)) missing.push(h);
  }

  for (let i = 0; i < missing.length; i += BATCH) {
    const slice = missing.slice(i, i + BATCH);
    const results = await Promise.allSettled(
      slice.map((h) => baseRpc<{ from?: string } | null>("eth_getTransactionByHash", [h])),
    );
    results.forEach((result, j) => {
      const from = result.status === "fulfilled" ? result.value?.from : undefined;
      // A sender we could not read is null, not an error: the pool itself is
      // still worth reporting, and this is one field on it.
      if (from) {
        senders.set(slice[j], from.toLowerCase());
        senderCache.set(slice[j], from.toLowerCase());
      }
    });
  }

  // Oldest first out, since pools age out of the window in the same order.
  if (senderCache.size > SENDER_CACHE_MAX) {
    for (const k of [...senderCache.keys()].slice(0, senderCache.size - SENDER_CACHE_MAX)) {
      senderCache.delete(k);
    }
  }
  return senders;
}

/** A block's number and time in seconds. A host that lacks the block, or lags behind, has not answered. */
async function readBlock(tag: string, minedAfter = 0): Promise<{ number: number; time: number }> {
  const block = await baseRpc<{ number: string; timestamp: string }>("eth_getBlockByNumber", [tag, false], (b) => {
    if (!Number.isSafeInteger(Number(b?.number)) || !(Number(b?.timestamp) * 1000 > minedAfter)) {
      throw new Error("missing or outdated block");
    }
  });
  return { number: Number(block.number), time: Number(block.timestamp) };
}

async function readLogs(fromBlock: number, toBlock: number, topics: unknown[]): Promise<RawLog[]> {
  const starts: number[] = [];
  for (let start = fromBlock; start <= toBlock; start += LOG_CHUNK) starts.push(start);
  const logs: RawLog[] = [];
  for (let i = 0; i < starts.length; i += LOG_LANES) {
    const parts = await Promise.all(starts.slice(i, i + LOG_LANES).map((start) => baseRpc<RawLog[]>("eth_getLogs", [
      { fromBlock: hex(start), toBlock: hex(Math.min(start + LOG_CHUNK - 1, toBlock)), address: POOL_MANAGER, topics },
    ], (part) => { if (!Array.isArray(part)) throw new Error("invalid logs"); })));
    logs.push(...parts.flat());
  }
  return logs;
}

async function readWindow(): Promise<Window> {
  const head = await readBlock("latest", Date.now() - MAX_HEAD_AGE_MS);
  const older = await readBlock(hex(Math.max(0, head.number - INTERVAL_BLOCKS)));
  const blockSeconds = (head.time - older.time) / (head.number - older.number);
  if (!(blockSeconds > 0)) throw new Error("Invalid block times");
  const fromBlock = Math.max(0, head.number - Math.ceil((WINDOW_MINUTES * 60) / blockSeconds));

  // Both log reads end at the head used to calculate timestamps and ages.
  const created = await readLogs(fromBlock, head.number, [toEventSelector(INITIALIZE)]);

  const decoded = created.map((log) => {
    const { args } = decodeEventLog({ abi: [INITIALIZE], data: log.data, topics: log.topics }) as {
      args: {
        id: string;
        currency0: string;
        currency1: string;
        fee: number;
        hooks: string;
      };
    };
    return { ...args, block: Number(BigInt(log.blockNumber)), tx: log.transactionHash };
  });

  // One filter answers "was this funded" for every pool in the window: v4
  // indexes ModifyLiquidity by pool id, and a topic slot accepts an array.
  const ids = decoded.map((d) => d.id);
  let funded = new Set<string>();
  if (ids.length) {
    const mods = await readLogs(fromBlock, head.number, [toEventSelector(MODIFY_LIQUIDITY), ids]);
    funded = new Set(mods.map((m) => m.topics[1].toLowerCase()));
  }

  // A nonzero hook shared by many pools may be a launchpad; one seen exactly
  // once may be bespoke. Usage alone does not verify either interpretation.
  // Zero means the pool has no hook. Counted over the whole window, not the
  // caller's slice, so the number means the same thing at any window size.
  const hookUse = new Map<string, number>();
  for (const d of decoded) {
    const hook = d.hooks.toLowerCase();
    hookUse.set(hook, (hookUse.get(hook) ?? 0) + 1);
  }

  // Not every launch pairs against ETH or USDC: some launchpads back their
  // tokens with their own asset, or with another of their tokens. Counting how
  // often each side shows up in the window separates them without guessing —
  // the backing asset recurs, the token being launched does not.
  const currencyUse = new Map<string, number>();
  for (const d of decoded) {
    for (const c of [d.currency0.toLowerCase(), d.currency1.toLowerCase()]) {
      currencyUse.set(c, (currencyUse.get(c) ?? 0) + 1);
    }
  }

  const pools: FreshPool[] = decoded.map((d) => {
    const c0 = d.currency0.toLowerCase();
    const c1 = d.currency1.toLowerCase();
    const c0Quote = c0 in QUOTES;
    const c1Quote = c1 in QUOTES;

    let token: string | null;
    let quote: string | null;
    let tokenBasis: FreshPool["tokenBasis"];
    if (c0Quote !== c1Quote) {
      quote = c0Quote ? c0 : c1;
      token = c0Quote ? c1 : c0;
      tokenBasis = "quote-asset";
    } else if (c0Quote && c1Quote) {
      // Two majors paired together is not a launch at all.
      token = null;
      quote = null;
      tokenBasis = "both-quotes";
    } else {
      const u0 = currencyUse.get(c0) ?? 1;
      const u1 = currencyUse.get(c1) ?? 1;
      if (u0 === u1) {
        // Both sides equally new: saying which one launched would be a guess.
        token = null;
        quote = null;
        tokenBasis = "ambiguous";
      } else {
        quote = u0 > u1 ? c0 : c1;
        token = u0 > u1 ? c1 : c0;
        tokenBasis = "inferred-from-frequency";
      }
    }

    const dynamic = (d.fee & DYNAMIC_FEE_FLAG) !== 0;
    const age = Math.round((head.number - d.block) * blockSeconds);
    return {
      poolId: d.id,
      protocol: "uniswap-v4",
      token,
      tokenBasis,
      pair: [c0, c1],
      quote,
      quoteSymbol: quote ? (QUOTES[quote] ?? null) : null,
      block: d.block,
      createdAt: new Date((head.time - age) * 1000).toISOString(),
      ageSeconds: age,
      funded: funded.has(d.id.toLowerCase()),
      launchTx: d.tx,
      launchedBy: null,
      hook: d.hooks.toLowerCase(),
      hookPools: hookUse.get(d.hooks.toLowerCase()) ?? 1,
      feeMode: dynamic ? "dynamic" : "static",
      feeBps: dynamic ? null : d.fee / 100,
    };
  });

  pools.sort((a, b) => a.ageSeconds - b.ageSeconds);
  return { pools, headBlock: head.number, fromBlock, at: new Date().toISOString() };
}

/**
 * The wallet that opened this token's pool, if it launched inside the window.
 *
 * /api/base/safety uses this when no index knows the token yet, which for a
 * launch minutes old is the normal case. Reads the same cached window and the
 * same remembered senders, so asking costs a lookup rather than a scan.
 */
export async function launcherOf(token: string): Promise<{ address: string; tx: string } | null> {
  const window = await cached("fresh", 30_000, readWindow);
  const pool = window.pools.find((p) => p.token === token.toLowerCase());
  if (!pool) return null;

  const address = (await sendersOf([pool.launchTx])).get(pool.launchTx);
  return address ? { address, tx: pool.launchTx } : null;
}

/**
 * `minutes` is how far back to look (default 10, max 60) and `limit` caps the
 * list. `fundedOnly` drops pools nobody has put anything into yet.
 */
export async function getFreshPools(
  minutesRaw?: string,
  limitRaw?: string,
  fundedOnlyRaw?: string,
) {
  const minutes = optionalInt("minutes", minutesRaw, { min: 1, max: MAX_MINUTES }) ?? DEFAULT_MINUTES;
  const limit = optionalInt("limit", limitRaw, { min: 1, max: 50 }) ?? DEFAULT_LIMIT;
  const fundedOnly = optionalBoolean('fundedOnly', fundedOnlyRaw) ?? false;

  // Short TTL: this endpoint's whole point is that the answer is seconds old.
  const window = await cached("fresh", 30_000, readWindow);

  const cutoff = minutes * 60;
  const inWindow = window.pools.filter((p) => p.ageSeconds <= cutoff);
  const shown = (fundedOnly ? inWindow.filter((p) => p.funded) : inWindow).slice(0, limit);

  // Only what the caller will actually see gets a sender lookup. The hour-long
  // window holds hundreds of pools and resolving all of them cost fourteen
  // seconds for fields nobody asked for.
  const senders = await sendersOf(shown.map((p) => p.launchTx));
  const pools = shown.map((p) => ({ ...p, launchedBy: senders.get(p.launchTx) ?? null }));

  return {
    chain: "base",
    scope: "uniswap-v4",
    windowMinutes: minutes,
    headBlock: window.headBlock,
    pools,
    summary: {
      found: inWindow.length,
      funded: inWindow.filter((p) => p.funded).length,
      bespokeHooks: inWindow.filter((p) => p.hook !== ZERO_ADDRESS && p.hookPools === 1).length,
      shown: pools.length,
    },
    method:
      "Read from the Uniswap v4 PoolManager's own Initialize log on Base, so a pool appears about a block after it exists. `funded` comes from ModifyLiquidity events for the same pool id, read through the reported headBlock. `hookPools` counts how many pools in the last hour share that hook. A zero hook address means there is no hook; `bespokeHooks` counts only nonzero hooks seen once. Shared hooks may belong to launchpads and unique hooks may be bespoke, but usage does not verify their purpose or safety. `tokenBasis` says how the launched side was identified — against a known quote asset, or inferred because the other side recurs across the window as a backing asset; when both sides are equally new it stays null rather than guessing, and `pair` always carries both. `launchedBy` is the sender of the pool-opening transaction, read from the chain rather than an index — for a launchpad pool that is the person who pressed the button, not the factory; it is who opened the pool, which is not necessarily who deployed the token. Ages are derived from block height and the block interval measured from the chain's own timestamps.",
    notMeasured:
      "USD liquidity. v4 keeps every pool's tokens in one singleton contract, and the pool's liquidity at the current tick reads 0 for most fresh launches, so any USD figure here would be invented. /api/base/radar carries real liquidity and volume once an indexer has the pool, minutes later.",
    at: window.at,
  };
}
