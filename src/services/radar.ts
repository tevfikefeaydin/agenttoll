import { cached } from "./cache.js";
import { fetchJsonRetrying, fromSources, reportedAmount } from "./sources.js";
import { optionalInt, optionalNumber } from "./params.js";

interface NewPool {
  attributes: {
    name: string;
    address: string;
    pool_created_at: string;
    base_token_price_usd?: unknown;
    volume_usd?: { h24?: unknown };
    reserve_in_usd?: unknown;
  };
  relationships?: { base_token?: { data?: { id?: string } } };
}

/** GeckoTerminal ids look like "base_0xabc…"; callers want the bare address. */
const tokenAddress = (pool: NewPool): string | null => {
  const id = pool.relationships?.base_token?.data?.id;
  const addr = id?.replace(/^base_/, "").toLowerCase();
  return addr && /^0x[0-9a-f]{40}$/.test(addr) ? addr : null;
};

interface RadarPool {
  name: string;
  pool: string;
  /** The new token itself — pass it to /api/base/safety before touching it. */
  token: string | null;
  createdAt: string;
  /** Null when the provider does not report it, like the other two. */
  priceUsd: number | null;
  volume24hUsd: number | null;
  liquidityUsd: number | null;
}

/** The provider listing as we cache it: every fresh pool, no caller filters yet. */
interface RadarData {
  pools: RadarPool[];
  source: string;
  /** What is missing from the listing, in words for the caller. */
  gaps: string[];
  /** The page with the older pools could not be read. */
  truncated: boolean;
  at: string;
}

/** What a caller gets back: their floor applied, and the count that survived. */
interface Radar {
  chain: string;
  pools: RadarPool[];
  source: string;
  /** Set, with a note, when the provider's listing could not be used completely. */
  partial?: true;
  note?: string;
  at: string;
  minLiquidityUsd: number;
  count: number;
}

// New token radar: pools created on Base in the last ~24h that already carry
// real liquidity. The liquidity floor filters out the worst of the spam;
// callers can raise or lower it per call.
export const DEFAULT_MIN_LIQUIDITY_USD = 10_000;
const DEFAULT_LIMIT = 15;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The source that lists new pools. The other one only finds a new pool that is already among the busiest. */
export const NEW_POOLS = "geckoterminal-new-pools";

async function fetchPools(path: string): Promise<NewPool[]> {
  const json = (await fetchJsonRetrying(
    `https://api.geckoterminal.com/api/v2/networks/base/${path}`,
    { headers: { Accept: "application/json" } },
  )) as { data?: NewPool[] };
  if (!Array.isArray(json?.data)) throw new Error("invalid pool response");
  return json.data;
}

function readPool(row: NewPool): RadarPool | null {
  const a = row?.attributes;
  if (!a?.address || !Number.isFinite(Date.parse(a.pool_created_at))) return null;
  return {
    name: a.name,
    pool: a.address,
    token: tokenAddress(row),
    createdAt: a.pool_created_at,
    priceUsd: reportedAmount(a.base_token_price_usd),
    volume24hUsd: reportedAmount(a.volume_usd?.h24),
    liquidityUsd: reportedAmount(a.reserve_in_usd),
  };
}

function shape(rows: NewPool[], source: string, freshOnly: boolean, truncated = false): RadarData {
  const readable = rows.map(readPool).filter((p): p is RadarPool => p !== null);
  // One unreadable row must not cost the caller the others. None readable means the source is broken.
  if (rows.length && readable.every((p) => p.liquidityUsd === null)) throw new Error("no readable pool in the listing");
  const skipped = rows.length - readable.length;
  const gaps = [
    truncated ? "The provider's second page was unavailable; pools listed there are missing." : "",
    freshOnly ? "The new-pool listing was unavailable; these are only the pools of the last 24 hours among the 20 busiest on Base." : "",
    skipped ? `${skipped} listed pool(s) without a readable address or creation time were left out.` : "",
  ].filter(Boolean);
  const cutoff = Date.now() - DAY_MS;
  // The listing moves while we read its pages, so one pool can be on both.
  const pools = [...new Map(readable.map((p) => [p.pool, p])).values()]
    // The volume listing spans all pools, so it needs the age filter applied.
    .filter((p) => !freshOnly || Date.parse(p.createdAt) >= cutoff)
    .sort((a, b) => (b.volume24hUsd ?? -1) - (a.volume24hUsd ?? -1));
  // A valid quiet or low-liquidity listing is still data. Apply the caller's
  // floor after caching, rather than treating the default floor as source health.
  return { pools, source, gaps, truncated, at: new Date().toISOString() };
}

/**
 * The provider's whole listing, before anyone's floor or limit. Longer TTL than
 * the market feeds: new pools move slowly and this is the endpoint most exposed
 * to the provider's rate limit. An incomplete listing is asked for again sooner.
 */
export const radarListing = () => cached("radar", 300_000, () =>
  fromSources<RadarData>("base new-token radar", [
    {
      name: NEW_POOLS,
      load: async () => {
        // Sequential, not parallel: two simultaneous calls are twice as
        // likely to trip the per-minute limit.
        const first = await fetchPools("new_pools?page=1");
        const second = await fetchPools("new_pools?page=2").catch(() => null);
        return shape([...first, ...(second ?? [])], NEW_POOLS, false, !second);
      },
    },
    {
      // Degraded path: the top-volume listing, narrowed to pools born today.
      name: "geckoterminal-volume",
      load: async () =>
        shape(await fetchPools("pools?sort=h24_volume_usd_desc&page=1"), "geckoterminal-recent-volume", true),
    },
  ]),
  (listing) => (listing.source === NEW_POOLS && !listing.truncated ? 300_000 : 60_000),
);

/**
 * New pools on Base, newest-and-busiest first.
 *
 * `minLiquidity` sets the spam floor in USD (default $10,000) and `limit` caps
 * the list (default 15). The provider response is cached whole, so both knobs
 * are free: a wider or narrower request never costs an extra upstream call.
 */
export async function getNewTokenRadar(
  minLiquidityRaw?: string,
  limitRaw?: string,
): Promise<Radar> {
  const minLiquidityUsd =
    optionalNumber("minLiquidity", minLiquidityRaw, { min: 0, max: 1_000_000_000 }) ??
    DEFAULT_MIN_LIQUIDITY_USD;
  const limit = optionalInt("limit", limitRaw, { min: 1, max: 30 }) ?? DEFAULT_LIMIT;

  const listing = await radarListing();
  const pools = listing.pools.filter((p) => p.liquidityUsd !== null && p.liquidityUsd >= minLiquidityUsd).slice(0, limit);
  // The busiest pools say nothing about the other new ones, so none of them is not an answer to charge for.
  if (!pools.length && listing.source !== NEW_POOLS) {
    throw new Error("The new-pool listing is unavailable right now, and no new pool above your floor is among the busiest — please retry");
  }
  const unknown = listing.pools.filter((p) => p.liquidityUsd === null).length;
  const notes = [...listing.gaps, unknown ? `${unknown} listed pool(s) without a reported liquidity were left out.` : ""].filter(Boolean);
  return {
    chain: "base", minLiquidityUsd, count: pools.length, pools, source: listing.source,
    ...(notes.length ? { partial: true, note: notes.join(" ") } : {}), at: listing.at,
  };
}
