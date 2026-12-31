import type { RequestHandler } from "express";

const WINDOW_MS = 60_000;
const CAPACITY_PER_TIER = 2_500;

type Bucket = { count: number; reset: number };

/** One IPv6 customer controls a whole /64, so meter that instead of each address. */
function rateLimitClient(ip = "?"): string {
  const mapped = /^::ffff:(\d+(?:\.\d+){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.split("%")[0].split("::").map(part => part ? part.split(":") : []);
  const groups = tail ? [...head, ...Array<string>(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  return groups.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(":") + "::/64";
}

export function createRateLimiter(
  freePaths: ReadonlySet<string>,
  normalizePath: (path: string) => string,
  nowMs: () => number = () => performance.now(),
): RequestHandler {
  const freeBuckets = new Map<string, Bucket>();
  const paidBuckets = new Map<string, Bucket>();

  return (req, res, next) => {
    const pathname = normalizePath(req.path);
    if (!pathname.startsWith("/api/") && !pathname.startsWith("/.well-known/")) return next();

    const free = freePaths.has(pathname);
    const buckets = free ? freeBuckets : paidBuckets;
    const max = free ? 60 : 600;
    const key = rateLimitClient(req.ip);
    const now = nowMs();

    // Fixed windows and a monotonic clock keep expiry in insertion order.
    // Hits never move a bucket, so only the expired prefix needs scanning.
    let earliestReset = 0;
    for (const [id, entry] of buckets) {
      if (entry.reset > now) {
        earliestReset = entry.reset;
        break;
      }
      buckets.delete(id);
    }

    const slot = buckets.get(key);
    if (slot && slot.count < max) {
      slot.count++;
      return next();
    }
    if (!slot && buckets.size < CAPACITY_PER_TIER) {
      buckets.set(key, { count: 1, reset: now + WINDOW_MS });
      return next();
    }

    const retryAfter = Math.max(1, Math.ceil(((slot?.reset ?? earliestReset) - now) / 1000));
    const error = slot
      ? `Rate limited: at most ${max} calls a minute per IP`
      : "Rate limited: too many active clients";
    res.setHeader("Retry-After", String(retryAfter));
    res.status(429).json({ error, code: "RATE_LIMITED", retryable: true, retryAfter, requestId: res.getHeader("X-Request-Id") });
  };
}
