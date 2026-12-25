import { cached } from "./cache.js";
import { fetchJsonRetrying, fromSources, reportedAmount, reportedNumber } from "./sources.js";
import { optionalInt } from "./params.js";

interface Pool {
  attributes: {
    name: string;
    address: string;
    base_token_price_usd?: unknown;
    volume_usd?: { h24?: unknown };
    price_change_percentage?: { h24?: unknown };
    reserve_in_usd?: unknown;
  };
}

interface BaseTrending {
  chain: string;
  pools: {
    name: string;
    pool: string;
    /** These four are null when the provider does not report them. */
    priceUsd: number | null;
    volume24hUsd: number | null;
    change24hPct: number | null;
    liquidityUsd: number | null;
  }[];
  source: string;
  at: string;
}

const DEFAULT_LIMIT = 10;

const shape = (data: Pool[], source: string): BaseTrending => ({
  chain: "base",
  pools: data.map(({ attributes: a }) => ({
    name: a.name,
    pool: a.address,
    priceUsd: reportedAmount(a.base_token_price_usd),
    volume24hUsd: reportedAmount(a.volume_usd?.h24),
    change24hPct: reportedNumber(a.price_change_percentage?.h24),
    liquidityUsd: reportedAmount(a.reserve_in_usd),
  })),
  source,
  at: new Date().toISOString(),
});

async function pools(path: string): Promise<Pool[]> {
  const json = (await fetchJsonRetrying(
    `https://api.geckoterminal.com/api/v2/networks/base/${path}`,
    { headers: { Accept: "application/json" } },
  )) as { data?: Pool[] };
  if (!json.data?.length) throw new Error("empty response");
  return json.data;
}

// Trending DEX pools on Base. The fallback is the same provider's top-by-volume
// listing — it covers this endpoint failing on its own, not the provider being
// down, so `source` says which ranking produced the answer.
//
// The provider's page is cached whole and `limit` slices it per caller, so a
// wider request costs no extra upstream call.
export async function getBaseTrending(limitRaw?: string): Promise<BaseTrending> {
  const limit = optionalInt("limit", limitRaw, { min: 1, max: 20 }) ?? DEFAULT_LIMIT;
  const data = await cached("basetrending", 60_000, () =>
    fromSources<BaseTrending>("base trending pools", [
      { name: "geckoterminal-trending", load: async () => shape(await pools("trending_pools"), "geckoterminal-trending") },
      {
        name: "geckoterminal-volume",
        load: async () =>
          shape(await pools("pools?sort=h24_volume_usd_desc&page=1"), "geckoterminal-top-volume"),
      },
    ]),
  );
  return { ...data, pools: data.pools.slice(0, limit) };
}
