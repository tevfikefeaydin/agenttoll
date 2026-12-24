import { cached, fetchWithTimeout } from "./cache.js";
import { badRequest } from "./errors.js";
import { fetchJsonRetrying, fromSources } from "./sources.js";

interface TokenPrice {
  chain: string;
  token: string;
  usd: number;
  source: string;
  at: string;
}

function positivePrice(value: unknown): number | null {
  const price = typeof value === "number" || (typeof value === "string" && value.trim()) ? Number(value) : NaN;
  return Number.isFinite(price) && price > 0 ? price : null;
}

// Onchain spot price for any Base token by contract address.
export async function getBaseTokenPrice(address: string) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    badRequest("Invalid token address — expected 0x + 40 hex chars");
  }
  const addr = address.toLowerCase();
  return cached(`basetoken:${addr}`, 30_000, () => {
    const answers = { unlisted: false };
    return fromSources<TokenPrice>("base token", [
      { name: "geckoterminal", load: () => fromGeckoTerminal(addr, answers) },
      { name: "dexscreener", load: () => fromDexScreener(addr, answers) },
    ]);
  });
}

async function fromGeckoTerminal(addr: string, answers: { unlisted: boolean }): Promise<TokenPrice> {
  const json = (await fetchJsonRetrying(
    `https://api.geckoterminal.com/api/v2/simple/networks/base/token_price/${addr}`,
    { headers: { Accept: "application/json" } },
  )) as { data?: { attributes?: { token_prices?: Record<string, string | null> } } };
  const prices = json.data?.attributes?.token_prices;
  answers.unlisted = Boolean(prices) && (prices![addr] ?? null) === null;
  const price = positivePrice(prices?.[addr]);
  if (price === null) throw new Error("no valid positive price for this token");
  return { chain: "base", token: addr, usd: price, source: "geckoterminal", at: new Date().toISOString() };
}

async function fromDexScreener(addr: string, answers: { unlisted: boolean }): Promise<TokenPrice> {
  const res = await fetchWithTimeout(`https://api.dexscreener.com/latest/dex/tokens/${addr}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json()) as {
    pairs?: {
      chainId?: string;
      priceUsd?: string;
      liquidity?: { usd?: number };
      baseToken?: { address?: string };
    }[] | null;
  };
  // priceUsd always describes the pair's BASE token, so pairs where our token
  // is the quote side would report the other asset's price. Keep only pairs
  // where we are the base token, then trust the deepest one on Base.
  const pairs = (json.pairs ?? []).filter((p) => p.chainId === "base" && p.baseToken?.address?.toLowerCase() === addr);
  // Both providers answered and neither knows the token: "please retry" would be the wrong advice.
  if (answers.unlisted && json.pairs !== undefined && !pairs.length) {
    badRequest("No Base pool with a price is known for this token. A new pool can take a few minutes to be listed");
  }
  const best = pairs
    .filter((p) => positivePrice(p.priceUsd) !== null)
    .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
  if (!best) throw new Error("no Base pair with this token as base");
  return {
    chain: "base",
    token: addr,
    usd: Number(best.priceUsd),
    source: "dexscreener",
    at: new Date().toISOString(),
  };
}
