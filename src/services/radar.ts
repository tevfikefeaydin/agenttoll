import { cached } from "./cache.js";
import { fetchJsonRetrying, fromSources } from "./sources.js";
import { optionalInt, optionalNumber } from "./params.js";

interface NewPool {
  attributes: {
    name: string;
    address: string;
    pool_created_at: string;
    base_token_price_usd: string;
    volume_usd: { h24: string };
    reserve_in_usd: unknown;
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
  priceUsd: number;
  volume24hUsd: number;
  liquidityUsd: number;
}

/** The provider listing as we cache it: every fresh pool, no caller filters yet. */
interface RadarData {
  chain: string;
  pools: RadarPool[];
  source: string;
  /** Set, with a note, when the provider's listing could not be used completely. */
  partial?: true;
  note?: string;
  at: string;
}

/** What a caller gets back: their floor applied, and the count that survived. */
interface Radar extends RadarData {
  minLiquidityUsd: number;
  count: number;
}

// New token radar: pools created on Base in the last ~24h that already carry
// real liquidity. The liquidity floor filters out the worst of the spam;
// callers can raise or lower it per call.
export const DEFAULT_MIN_LIQUIDITY_USD = 10_000;
const DEFAULT_LIMIT = 15;
const DAY_MS = 24 * 60 * 60 * 1000;

async function fetchPools(path: string): Promise<NewPool[]> {
  const json = (await fetchJsonRetrying(
    `https://api.geckoterminal.com/api/v2/networks/base/${path}`,
    { headers: { Accept: "application/json" } },
  )) as { data?: NewPool[] };
  if (!Array.isArray(json?.data)) throw new Error("invalid pool response");
  return json.data;
}

function parseLiquidity(value: unknown): number | null {
  if ((typeof value !== "string" && typeof value !== "number") ||
      (typeof value === "string" && value.trim() === "")) return null;
  const liquidity = Number(value);
  return Number.isFinite(liquidity) && liquidity >= 0 ? liquidity : null;
}

function readPool(row: NewPool): RadarPool | null {
  const a = row?.attributes;
  const liquidityUsd = parseLiquidity(a?.reserve_in_usd);
  if (liquidityUsd === null || !a.address || !Number.isFinite(Date.parse(a.pool_created_at))) return null;
  return {
    name: a.name,
    pool: a.address,
    token: tokenAddress(row),
    createdAt: a.pool_created_at,
    priceUsd: Number(a.base_token_price_usd),
    volume24hUsd: Number(a.volume_usd?.h24 ?? 0),
    liquidityUsd,
  };
}

function shape(rows: NewPool[], source: string, freshOnly: boolean, note = ""): RadarData {
  const readable = rows.map(readPool).filter((p): p is RadarPool => p !== null);
  // One unreadable row must not cost the caller the others. None readable means the source is broken.
  if (rows.length && !readable.length) throw new Error("no readable pool in the listing");
  const skipped = rows.length - readable.length;
  const notes = [note, skipped ? `${skipped} listed pool(s) without a readable liquidity or creation time were left out.` : ""]
    .filter(Boolean).join(" ");
  const cutoff = Date.now() - DAY_MS;
  // The listing moves while we read its pages, so one pool can be on both.
  const pools = [...new Map(readable.map((p) => [p.pool, p])).values()]
    // The volume listing spans all pools, so it needs the age filter applied.
    .filter((p) => !freshOnly || Date.parse(p.createdAt) >= cutoff)
    .sort((a, b) => b.volume24hUsd - a.volume24hUsd);
  // A valid quiet or low-liquidity listing is still data. Apply the caller's
  // floor after caching, rather than treating the default floor as source health.
  return { chain: "base", pools, source, ...(notes ? { partial: true, note: notes } : {}), at: new Date().toISOString() };
}

/**
 * The provider's whole listing, before anyone's floor or limit. Longer TTL than
 * the market feeds: new pools move slowly and this is the endpoint most exposed
 * to the provider's rate limit.
 */
export const radarListing = () => cached("radar", 300_000, () =>
  fromSources<RadarData>("base new-token radar", [
    {
      name: "geckoterminal-new-pools",
      load: async () => {
        // Sequential, not parallel: two simultaneous calls are twice as
        // likely to trip the per-minute limit.
        const first = await fetchPools("new_pools?page=1");
        const second = await fetchPools("new_pools?page=2").catch(() => null);
        return shape([...first, ...(second ?? [])], "geckoterminal-new-pools", false,
          second ? "" : "The provider's second page was unavailable; pools listed there are missing.");
      },
    },
    {
      // Degraded path: the top-volume listing, narrowed to pools born today.
      name: "geckoterminal-volume",
      load: async () =>
        shape(await fetchPools("pools?sort=h24_volume_usd_desc&page=1"), "geckoterminal-recent-volume", true,
          "The new-pool listing was unavailable; these are only the pools of the last 24 hours among the 20 busiest on Base."),
    },
  ]),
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

  const data = await radarListing();
  const pools = data.pools.filter((p) => p.liquidityUsd >= minLiquidityUsd).slice(0, limit);
  return { ...data, minLiquidityUsd, count: pools.length, pools };
}
