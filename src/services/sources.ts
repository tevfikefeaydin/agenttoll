import { requestContext } from "../request-context.js";
import { fetchWithTimeout } from "./cache.js";
import { BadRequestError } from "./errors.js";

/**
 * Tries each source in order and returns the first that answers. Upstreams are
 * free public APIs — they rate-limit, wobble and occasionally go down — so no
 * endpoint should depend on a single one.
 */
export interface Source<T> {
  name: string;
  load: () => Promise<T>;
}

// A message may quote the request back. Keep the status or reason, not addresses, URLs or payloads.
const failureText = (error: unknown) => String((error as Error)?.message ?? error)
  .replace(/(https?:\/\/[^\s/?#]+)\S*/gi, "$1").replace(/0x[0-9a-f]{8,}/gi, "0x…").replace(/[{\[].*$/s, "").slice(0, 120).trim();

/** A number a provider reports, as a number or as text. Null when it is missing or unreadable, which is not zero. */
export const reportedNumber = (value: unknown): number | null => {
  const n = typeof value === "number" || (typeof value === "string" && value.trim()) ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
};
/** The same for a price or a quantity, which cannot be negative. */
export const reportedAmount = (value: unknown): number | null => {
  const n = reportedNumber(value);
  return n !== null && n >= 0 ? n : null;
};

/** `label` goes to the logs: name the data, never the wallet, token or symbol that was asked for. */
export async function fromSources<T>(label: string, sources: Source<T>[]): Promise<T> {
  const failures: string[] = [];
  for (const source of sources) {
    try {
      return await source.load();
    } catch (err) {
      // A source that recognized the caller's mistake has answered. No other source can fix it.
      if (err instanceof BadRequestError) throw err;
      failures.push(`${source.name}: ${failureText(err)}`);
    }
  }
  // Only reached when every source failed; the detail helps us fix it fast.
  console.warn(JSON.stringify({ t: new Date().toISOString(), allSourcesFailed: label, failures }));
  throw new Error(`Upstream data is unavailable for ${label} right now — please retry`);
}

/**
 * GeckoTerminal's free tier allows ~30 requests a minute across all of our
 * serverless instances, so a burst gets 429s. One short retry clears the
 * transient case; sustained limiting still falls through to the next source.
 */
export async function fetchJsonRetrying(
  url: string,
  init: RequestInit = {},
  attempts = 2,
): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetchWithTimeout(url, init);
    if (res.ok) return res.json();
    if (res.status !== 429 || attempt >= attempts) throw new Error(`HTTP ${res.status}`);
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }
}

/**
 * Blockscout's public API needs no key, but a key gets its own 10 req/s
 * quota instead of sharing the anonymous pool. Anonymous first (works for
 * everyone, including self-hosters with no key configured), then one retry
 * with the key if we have one — this only helps when the first failure was
 * rate-limiting, not when Blockscout's backend itself is degraded, since a
 * keyed request hits the same indexer. Callers that have a second source of
 * their own can pass retryWithKey: false and fail over instead of waiting.
 */
export async function blockscoutFetch(
  url: string,
  init: RequestInit = {},
  ms = 4000,
  { retryWithKey = true }: { retryWithKey?: boolean } = {},
): Promise<Response> {
  try {
    const res = await fetchWithTimeout(url, init, ms);
    if (res.ok) return res;
    throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    const key = process.env.BLOCKSCOUT_API_KEY;
    // A caller with its own fallback is better off spending the next second
    // there than on a second try against the same unhealthy indexer.
    if (!key || !retryWithKey) throw err;
    const keyed = url + (url.includes("?") ? "&" : "?") + `apikey=${encodeURIComponent(key)}`;
    const res = await fetchWithTimeout(keyed, init, ms);
    if (res.ok) return res;
    throw new Error(`HTTP ${res.status}`);
  }
}

/** Public Base RPCs, tried in order. */
const BASE_RPCS = [
  "https://mainnet.base.org",
  "https://base-rpc.publicnode.com",
  "https://base.meowrpc.com",
];

// A host that timed out is asked last for a minute, so one that hangs costs a
// request its wait once instead of on every read.
const HOST_REST_MS = 60_000;
const restingUntil = new Map<string, number>();

/** `check` throws on an answer the caller cannot use, which moves on to the next host. */
export async function baseRpc<T>(method: string, params: unknown[] = [], check?: (result: T) => void): Promise<T> {
  const resting = (url: string) => Number((restingUntil.get(url) ?? 0) > Date.now());
  // Only log reads scan enough blocks to need a long wait.
  const limitMs = method === "eth_getLogs" ? 8_000 : 3_000;
  return fromSources<T>(
    `base rpc ${method}`,
    [...BASE_RPCS].sort((a, b) => resting(a) - resting(b)).map((url) => ({
      name: new URL(url).host,
      load: async () => {
        try {
          const res = await fetchWithTimeout(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          }, limitMs);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const json = (await res.json()) as { result?: T; error?: { message: string } };
          if (json.error) throw new Error(json.error.message);
          if (json.result === undefined) throw new Error("empty result");
          check?.(json.result);
          return json.result;
        } catch (error) {
          // Running out of the request's own time says nothing about the host.
          if ((error as Error).name === "TimeoutError" && !requestContext.getStore()?.signal.aborted) {
            restingUntil.set(url, Date.now() + HOST_REST_MS);
          }
          throw error;
        }
      },
    })),
  );
}
