/**
 * Keeps our endpoints inside CDP's x402 Bazaar index.
 *
 * CDP drops a resource from discovery once it has gone 30 days without a
 * settled payment ("Resources that have been called at least once but have had
 * no activity in the last 30 days are excluded from results"). Until organic
 * traffic covers that on its own, this makes one real paid call a day, rotating
 * through the catalogue so every endpoint is touched well inside the window.
 *
 * Whoever settled longest ago is next (WARM_RECORD, kept between runs by the
 * workflow). Picking by date alone skipped an endpoint for a whole rotation when
 * its one call failed: 42 days without a payment, so out of the index.
 *
 * It reads the catalogue rather than a list of its own. The list it used to
 * carry had drifted three endpoints behind ENDPOINTS, and because the Bazaar
 * indexes what the facilitator settles — not what /.well-known/x402 declares —
 * /api/try/spread, /api/base/radar/history and /api/base/scorecard were absent
 * from discovery for as long as they had existed. Deriving the paths means a
 * new endpoint is warmed without anyone remembering this file.
 *
 * Costs about $0.002 a day. Run it from a scheduled task:
 *   node scripts/keep-warm.mjs
 *   node scripts/keep-warm.mjs --path=/api/base/scorecard   # repair one now
 *   node scripts/keep-warm.mjs --dry-run                  # no HTTP or wallet
 *   node scripts/keep-warm.mjs --quote-only               # unsigned quote only
 */
import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { decodePaymentResponseHeader } from "@x402/fetch";
import { ENDPOINTS } from "../dist/endpoints.js";
import { automationOptions, automationPayment, previewAutomation, automationFailure, paymentRejection } from "./automation-payment.mjs";
import { failRun, isTemporary } from "./automation-result.mjs";

// Actions logs are public. Keep results/costs, but never print wallet addresses,
// transaction hashes, signed payload identifiers or a hex private key.
const publicLine = (line) => line.replace(/0x[0-9a-fA-F]{40,}/g, '[redacted]');
const writePublic = (line) => console.log(publicLine(line));
const writePublicError = (line) => console.error(publicLine(line));

// Which endpoints get warmed is the catalogue's business; how each one is
// called cheaply is this file's. A route's price is fixed, so nothing here
// changes what we pay — only how much work the call asks an upstream to do.
const PAY_TO = "0xe55359021a6a22d8385b827405991c56075f56f8";
const TUNING = {
  "/api/base/scout": { query: "?pools=1" },
  "/api/base/fresh": { query: "?minutes=10&limit=3" },
  "/api/base/scorecard": { query: "?days=1" },
  "/api/base/portfolio/{address}": { query: "?minValue=1000&limit=5" },
  "/api/watch/price/{symbol}": { query: "?ref=1900&pct=2" },
  // The catalogue's stand-in address is WETH, whose transaction history is far
  // too long for this endpoint to read inside the deadline — it answers 500
  // every time. Our own receiver is quiet enough to come back in a quarter of
  // a second, and a warming call only needs the route to settle.
  "/api/watch/address/{address}": { params: { address: PAY_TO } },
};

for (const path of Object.keys(TUNING)) {
  if (!ENDPOINTS.some((e) => e.path === path)) {
    throw new Error(`TUNING names ${path}, which the catalogue no longer has`);
  }
}

// Every path parameter already has a working stand-in in the catalogue — the
// same values the published examples are generated from.
const concrete = (endpoint) => {
  const tuning = TUNING[endpoint.path] ?? {};
  const params = { ...(endpoint.discovery?.pathParams ?? {}), ...(tuning.params ?? {}) };
  const path = endpoint.path.replace(/\{(\w+)\}/g, (_, name) => {
    const value = params[name];
    if (value === undefined) throw new Error(`${endpoint.path}: no discovery.pathParams.${name} to call it with`);
    return encodeURIComponent(value);
  });
  return path + (tuning.query ?? "");
};

const DAY = 86_400_000;
// A failed endpoint steps aside this long, so that it cannot hold up the others.
const RETRY_DAYS = 4;

/** When each endpoint last settled and last failed, in milliseconds by tool name. */
function readRecord(now) {
  let saved = {};
  try {
    saved = JSON.parse(readFileSync(process.env.WARM_RECORD, "utf8"));
  } catch { /* A local or first run, or the workflow cache has expired. */ }
  // Without a record, assume the rotation by date: today's turn is the oldest.
  const turns = ENDPOINTS.length;
  const age = (index) => (Math.floor(now / DAY) - index + turns - 1) % turns + 1;
  return Object.fromEntries(ENDPOINTS.map(({ tool }, index) =>
    [tool, saved[tool] ?? { settled: now - age(index) * DAY, failed: 0 }]));
}

const now = Date.now();
const record = readRecord(now);
const steppedAside = ({ settled, failed }) => failed > settled && now - failed < RETRY_DAYS * DAY;
const rotation = () => ENDPOINTS.toSorted(({ tool: a }, { tool: b }) =>
  steppedAside(record[a]) - steppedAside(record[b]) || record[a].settled - record[b].settled);

function remember(endpoint, outcome) {
  record[endpoint.tool][outcome] = now;
  if (process.env.WARM_RECORD) writeFileSync(process.env.WARM_RECORD, JSON.stringify(record, null, 2) + "\n");
}

/** Since when a failure would count: this endpoint's settlement if its last call failed too, else anyone's. */
function lastSettled(endpoint) {
  const own = record[endpoint?.tool];
  return own?.failed > own?.settled ? own.settled : Math.max(...Object.values(record).map(({ settled }) => settled));
}

// A manual run can name one endpoint, so a listing that has already lapsed is
// repaired today instead of waiting for its turn in the rotation.
let client;
let called;
let since = lastSettled();
try {
  const options = automationOptions({ allowPath: true });
  const asked = process.env.WARM_PATH?.trim() || options.path;
  const queue = asked
    ? ENDPOINTS.filter((e) => e.path === asked || concrete(e) === asked).slice(0, 1)
    : rotation();
  if (!queue.length) throw new Error(`No such endpoint: ${asked}`);

  for (const endpoint of queue) {
    client = automationPayment(concrete(endpoint), options.mode);
    if (await previewAutomation(client, writePublic)) process.exit(0);

    called = endpoint;
    since = lastSettled(endpoint);
    const started = Date.now();
    const res = await client.fetchWithPayment(client.url, { method: "GET" });
    // An operator-paused endpoint answers before anything is signed, so the next
    // in line gets the turn. Explicit repair runs still fail so they cannot claim
    // a settlement.
    if (!asked && res.status === 503 && (await res.clone().json().catch(() => null))?.code === 'ENDPOINT_PAUSED') {
      writePublic(JSON.stringify({ ok: true, skipped: true, reason: 'endpoint_paused',
        status: res.status, path: endpoint.path, tx: null, budget: client.getPaymentBudget() }));
      continue;
    }
    const receipt = res.headers.get("payment-response");
    const tx = receipt
      ? (decodePaymentResponseHeader(receipt)?.transaction ?? null)
      : null;
    const transactionConfirmed = typeof tx === 'string' && /^0x[0-9a-fA-F]{64}$/.test(tx) && !/^0x0{64}$/.test(tx);
    const ok = res.ok && transactionConfirmed;
    writePublic(
      JSON.stringify({
        ok,
        path: endpoint.path,
        status: res.status,
        ms: Date.now() - started,
        tx,
        transactionConfirmed,
        ...(paymentRejection(res) ? { paymentRejection: paymentRejection(res) } : {}),
        budget: client.getPaymentBudget(),
      }),
    );
    remember(endpoint, ok ? "settled" : "failed");
    if (!ok) failRun(isTemporary({ status: res.status }), since);
    process.exit();
  }
} catch (err) {
  if (called) remember(called, "failed");
  automationFailure(err, client, { write: writePublicError, since });
}
