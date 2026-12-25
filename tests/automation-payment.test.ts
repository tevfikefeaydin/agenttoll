import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";
import { generatePrivateKey } from "viem/accounts";
import { ENDPOINTS } from "../src/endpoints.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = fs.mkdtempSync(path.join(root, ".automation-tests-"));
const API = "https://agenttoll.app";
const RECIPIENT = "0xe55359021a6a22d8385b827405991c56075f56f8";
const key = generatePrivateKey(); // Disposable, unfunded, and only ever used with mocked HTTP.
const date = new Date().toISOString().slice(0, 10);
const { validateSnapshot } = await import(["..", "scripts", "publish-snapshot.mjs"].join("/"));
const scout = {
  chain: "base", at: `${date}T07:00:00.000Z`, minLiquidityUsd: 15000,
  summary: { found: 0, checked: 0, unchecked: 0, highRisk: 0, caution: 0, insufficientData: 0, clear: 0 },
  pools: [], source: "offline fixture", disclaimer: "Offline regression fixture",
};

before(async () => {
  // Exercise the CLI itself, compiled from current source rather than stale dist.
  // External wallet/HTTP packages stay real; only HTTP is replaced below.
  for (const script of ["keep-warm", "snapshot"]) {
    await build({
      entryPoints: [path.join(root, "scripts", `${script}.mjs`)],
      outfile: path.join(fixture, `${script}.mjs`),
      bundle: true, platform: "node", format: "esm", packages: "external",
      plugins: [{ name: "current-payment-source", setup(builder) {
        builder.onResolve({ filter: /\.\.\/dist\/.+\.js$/ }, args => ({
          path: path.join(root, "src", path.basename(args.path, ".js") + ".ts"),
        }));
      } }],
    });
  }
  fs.writeFileSync(path.join(fixture, "http-fixture.mjs"), `
    import fs from "node:fs";
    const scenario = JSON.parse(fs.readFileSync("scenario.json", "utf8"));
    if (scenario.scheduled) Date.now = () => 0;
    const calls = [];
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const signature = request.headers.get("payment-signature") ?? request.headers.get("x-payment");
      calls.push({ url: request.url, signed: Boolean(signature), redirect: init?.redirect ?? request.redirect });
      fs.writeFileSync("calls.json", JSON.stringify(calls));
      if (new URL(request.url).origin !== scenario.origin) throw new Error("Unexpected external HTTP/RPC call blocked by fixture");
      if (scenario.offline) throw new TypeError("fetch failed");
      const { origin, pathname } = new URL(request.url);
      if (scenario.paused === true || scenario.paused?.includes(pathname)) return Response.json({ code: "ENDPOINT_PAUSED" }, { status: 503 });
      scenario.quote.resource.url = origin + pathname;
      if (scenario.hang) return new Promise(() => {});
      if (!signature) return new Response(null, { status: scenario.redirect ? 302 : 402, headers: {
        "payment-required": Buffer.from(JSON.stringify(scenario.quote)).toString("base64"),
        ...(scenario.redirect ? { location: "https://untrusted.example/api/base/scout" } : {}),
      } });
      // The API reports a verification decline in PAYMENT-REQUIRED and a settlement decline in PAYMENT-RESPONSE.
      if (scenario.rejection) return new Response("{}", { status: 402, headers: scenario.rejectionStage === "settle" ? {
        "payment-response": Buffer.from(JSON.stringify({ success: false, errorReason: scenario.rejection, errorMessage: scenario.rejection, network: "eip155:8453", transaction: "" })).toString("base64"),
      } : {
        "payment-required": Buffer.from(JSON.stringify({ ...scenario.quote, error: scenario.rejection })).toString("base64"),
      } });
      return Response.json(scenario.body, { status: scenario.paidStatus ?? 200, headers: {
        "payment-response": Buffer.from(JSON.stringify({ success: true, transaction: "0x" + "a".repeat(64), network: "eip155:8453", payer: "0x" + "b".repeat(40) })).toString("base64"),
      } });
    };
  `);
});

after(() => {
  const resolved = path.resolve(fixture);
  assert.equal(path.dirname(resolved), path.resolve(root));
  assert.ok(path.basename(resolved).startsWith(".automation-tests-"));
  fs.rmSync(resolved, { recursive: true, force: true });
});

type Script = "keep-warm" | "snapshot";
function run(script: Script, options: {
  args?: string[]; env?: Record<string, string>; amount?: string;
  requirement?: Record<string, unknown>; body?: unknown; paidStatus?: number;
  hang?: boolean; offline?: boolean; redirect?: boolean; existing?: boolean; paused?: boolean | string[]; scheduled?: boolean; rotation?: boolean; rejection?: string; rejectionStage?: "verify" | "settle";
  /** Snapshots already in the checkout, and the keep-warm record of earlier runs. */
  published?: Record<string, unknown>; record?: Record<string, { settled: number; failed: number }>;
} = {}) {
  const cwd = fs.mkdtempSync(path.join(fixture, "run-"));
  const endpoint = script === "keep-warm" ? "/api/price/eth" : "/api/base/scout";
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(AGENT_|AGENTTOLL_|DOTENV_|WARM_PATH$|NETWORK$|ADDRESS$|FORCE$|NODE_OPTIONS$)/.test(name)) delete env[name];
  }
  Object.assign(env, { GITHUB_OUTPUT: path.join(cwd, "output"), WARM_RECORD: path.join(cwd, "record.json") }, options.env ?? {});
  const origin = new URL(env.AGENTTOLL_URL ?? API).origin;
  fs.writeFileSync(path.join(cwd, "scenario.json"), JSON.stringify({
    origin, hang: options.hang, offline: options.offline, redirect: options.redirect, paidStatus: options.paidStatus, paused: options.paused, scheduled: options.scheduled, rejection: options.rejection, rejectionStage: options.rejectionStage,
    body: options.body === undefined ? scout : options.body,
    quote: {
      x402Version: 2, resource: { url: origin + endpoint, mimeType: "application/json" },
      accepts: [{ scheme: "exact", network: "eip155:8453",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: RECIPIENT,
        amount: options.amount ?? (script === "keep-warm" ? "1000" : "8000"),
        maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" },
        ...options.requirement,
      }],
    },
  }));
  if (options.existing) {
    fs.mkdirSync(path.join(cwd, "data", "scout"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "data", "scout", `${date}.json`), "already captured\n");
  }
  for (const [day, snapshot] of Object.entries(options.published ?? {})) {
    fs.mkdirSync(path.join(cwd, "data", "scout"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "data", "scout", `${day}.json`), JSON.stringify(snapshot));
  }
  if (options.record) fs.writeFileSync(path.join(cwd, "record.json"), JSON.stringify(options.record));
  const result = spawnSync(process.execPath, [
    "--import", pathToFileURL(path.join(fixture, "http-fixture.mjs")).href,
    path.join(fixture, `${script}.mjs`),
    ...(script === "keep-warm" && !options.scheduled && !options.rotation ? ["--path=/api/price/eth"] : []), ...(options.args ?? []),
  ], { cwd, env, encoding: "utf8", timeout: 8000 });
  assert.ifError(result.error);
  const calls: { url: string; signed: boolean; redirect: string }[] = fs.existsSync(path.join(cwd, "calls.json"))
    ? JSON.parse(fs.readFileSync(path.join(cwd, "calls.json"), "utf8")) : [];
  const messages = `${result.stdout}\n${result.stderr}`;
  const json = messages.split(/\r?\n/).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const read = (name: string) => fs.existsSync(path.join(cwd, name)) ? fs.readFileSync(path.join(cwd, name), "utf8") : undefined;
  const outputs = Object.fromEntries((read("output") ?? "").split("\n").filter(Boolean).map(line => line.split(/=(.*)/s).slice(0, 2)));
  const record = JSON.parse(read("record.json") ?? "null") as Record<string, { settled: number; failed: number }> | null;
  return { ...result, calls, messages, json, cwd, outputs, record, data: path.join(cwd, "data", "scout") };
}

for (const script of ["keep-warm", "snapshot"] as const) {
  test(`${script}: dry-run resolves the request without a key, HTTP, signing, or data writes`, () => {
    const result = run(script, { args: ["--dry-run"] });
    assert.equal(result.status, 0, result.messages);
    assert.deepEqual(result.calls, []);
    assert.equal(fs.existsSync(result.data), false);
    assert.equal(result.json.at(-1)?.mode, "dry-run");
    assert.equal(result.json.at(-1)?.budget?.canSign, false);
    assert.equal(result.json.at(-1)?.budget?.totalUsdc, script === "keep-warm" ? "0.001000" : "0.008000");
  });

  test(`${script}: dry-run ignores even an invalid private key`, () => {
    const result = run(script, { args: ["--dry-run"], env: { AGENT_PRIVATE_KEY: "not-a-key" } });
    assert.equal(result.status, 0, result.messages);
    assert.deepEqual(result.calls, []);
  });

  test(`${script}: quote-only validates one unsigned quote and never creates a snapshot`, () => {
    const result = run(script, { args: ["--quote-only"] });
    assert.equal(result.status, 0, result.messages);
    assert.equal(result.calls.length, 1);
    assert.equal(result.calls[0].signed, false);
    assert.equal(result.calls[0].redirect, "manual");
    assert.equal(fs.existsSync(result.data), false);
    assert.equal(result.json.at(-1)?.budget?.canSign, false);
    assert.equal(result.json.at(-1)?.budget?.reservedUsdc, "0.000000");
  });

  test(`${script}: unknown options fail before an authenticated request`, () => {
    const result = run(script, { args: ["--dry-rnu"], env: { AGENT_PRIVATE_KEY: key } });
    assert.equal(result.status, 1, result.messages);
    assert.deepEqual(result.calls, []);
    assert.match(result.messages, /unknown|unsupported.*option/i);
  });

  test(`${script}: missing keys and invalid configuration fail before HTTP`, () => {
    const configurations: Record<string, string>[] = [
      {},
      { AGENT_PRIVATE_KEY: "not-a-key" },
      { AGENT_PRIVATE_KEY: key, AGENTTOLL_URL: "https://agenttoll.app/unexpected-path" },
      { AGENT_PRIVATE_KEY: key, AGENTTOLL_NETWORK: "unknown-chain" },
      { AGENT_PRIVATE_KEY: key, AGENTTOLL_TIMEOUT_MS: "NaN" },
      { AGENT_PRIVATE_KEY: key, AGENTTOLL_BUDGET_USDC: "-1" },
      { AGENT_PRIVATE_KEY: key, AGENTTOLL_MODE: "dry-rnu" },
    ];
    for (const env of configurations) {
      const result = run(script, { env });
      assert.equal(result.status, 1, result.messages);
      assert.equal(result.outputs.failure, "attention");
      assert.deepEqual(result.calls, []);
      assert.equal(fs.existsSync(result.data), false);
    }
  });

  test(`${script}: conflicting preview flags fail without paying`, () => {
    const result = run(script, { args: ["--dry-run", "--quote-only"], env: { AGENT_PRIVATE_KEY: key } });
    assert.equal(result.status, 1, result.messages);
    assert.deepEqual(result.calls, []);
  });

  test(`${script}: workflow preview mode never pays even with a key available`, () => {
    const result = run(script, { env: { AGENTTOLL_MODE: "quote-only", AGENT_PRIVATE_KEY: key } });
    assert.equal(result.status, 0, result.messages);
    assert.equal(result.calls.length, 1);
    assert.equal(result.calls[0].signed, false);
    assert.equal(result.json.at(-1)?.budget?.canSign, false);
    assert.equal(fs.existsSync(result.data), false);
  });

  test(`${script}: a custom host without explicit recipient is rejected before HTTP`, () => {
    const result = run(script, { env: { AGENT_PRIVATE_KEY: key, AGENTTOLL_URL: "https://custom.example" } });
    assert.equal(result.status, 1, result.messages);
    assert.deepEqual(result.calls, []);
    assert.match(result.messages, /recipient/i);
  });

  test(`${script}: a 50 USDC quote is rejected without a signed retry`, () => {
    const result = run(script, { env: { AGENT_PRIVATE_KEY: key }, amount: "50000000" });
    assert.equal(result.status, 1, result.messages);
    assert.equal(result.calls.length, 1);
    assert.equal(result.calls.some(call => call.signed), false);
    assert.match(result.messages, /ceiling|price/i);
    assert.equal(result.outputs.failure, "attention");
  });

  test(`${script}: an untrusted recipient is rejected without a signed retry`, () => {
    const result = run(script, { env: { AGENT_PRIVATE_KEY: key }, requirement: { payTo: "0x" + "1".repeat(40) } });
    assert.equal(result.status, 1, result.messages);
    assert.equal(result.calls.length, 1);
    assert.equal(result.calls.some(call => call.signed), false);
    assert.match(result.messages, /recipient/i);
  });

  test(`${script}: a lower configured budget blocks signing`, () => {
    const result = run(script, { env: { AGENT_PRIVATE_KEY: key, AGENTTOLL_BUDGET_USDC: "0" } });
    assert.equal(result.status, 1, result.messages);
    assert.equal(result.calls.length, 1);
    assert.equal(result.calls.some(call => call.signed), false);
    assert.match(result.messages, /budget/i);
  });

  test(`${script}: quote timeout ends the CLI without a signed retry`, () => {
    const result = run(script, { env: { AGENT_PRIVATE_KEY: key, AGENTTOLL_TIMEOUT_MS: "25" }, hang: true });
    assert.equal(result.status, 1, result.messages);
    assert.equal(result.calls.length, 1);
    assert.equal(result.calls.some(call => call.signed), false);
    assert.match(result.messages, /timed out/i);
    assert.equal(result.outputs.failure, "temporary");
    assert.equal(result.json.at(-1)?.budget?.reservedUsdc, "0.000000");
  });

  test(`${script}: a redirect cannot move a signing request to another origin`, () => {
    const result = run(script, { env: { AGENT_PRIVATE_KEY: key }, redirect: true });
    assert.equal(result.status, 1, result.messages);
    assert.equal(result.calls.length, 1);
    assert.equal(result.calls[0].signed, false);
    assert.equal(result.calls[0].redirect, "manual");
  });

  test(`${script}: HTTP failure after signing reports the reserved amount`, () => {
    const result = run(script, { env: { AGENT_PRIVATE_KEY: key }, paidStatus: 500 });
    assert.equal(result.status, 1, result.messages);
    assert.equal(result.calls.filter(call => call.signed).length, 1);
    assert.equal(result.json.at(-1)?.budget?.reservedUsdc, script === "keep-warm" ? "0.001000" : "0.008000");
    assert.equal(result.json.at(-1)?.budget?.spentUsdc, "0.000000");
    assert.equal(result.outputs.failure, "temporary");
    assert.equal(fs.existsSync(result.data), false);
  });

  test(`${script}: a signed payment the server rejects reports the allowlisted reason`, () => {
    for (const rejectionStage of ["verify", "settle"] as const) {
      const result = run(script, { env: { AGENT_PRIVATE_KEY: key }, rejection: "insufficient_funds", rejectionStage });
      assert.equal(result.status, 1, result.messages);
      assert.equal(result.calls.filter(call => call.signed).length, 1);
      assert.match(result.messages, /insufficient_funds/, rejectionStage);
      assert.equal(result.outputs.failure, "attention");
      assert.equal(fs.existsSync(result.data), false);
      // Anything that is not a short code (e.g. an echoed message or address) is dropped.
      const noisy = run(script, { env: { AGENT_PRIVATE_KEY: key }, rejection: "payer 0x" + "b".repeat(40) + " lacks funds", rejectionStage });
      assert.equal(noisy.status, 1, noisy.messages);
      assert.doesNotMatch(noisy.messages, /lacks funds/);
    }
  });

  test(`${script}: a normal fixture pays exactly once within the one-call budget`, () => {
    const result = run(script, { env: { AGENT_PRIVATE_KEY: key } });
    assert.equal(result.status, 0, result.messages);
    assert.equal(result.calls.length, 2);
    assert.equal(result.calls.filter(call => call.signed).length, 1);
    assert.equal(result.json.at(-1)?.budget?.spentUsdc, script === "keep-warm" ? "0.001000" : "0.008000");
    assert.equal(result.json.at(-1)?.budget?.remainingUsdc, "0.000000");
    if (script === 'keep-warm') {
      assert.equal(result.json.at(-1)?.transactionConfirmed, true);
      assert.equal(result.json.at(-1)?.tx, '[redacted]');
      assert.equal(result.json.at(-1)?.wallet, undefined);
      assert.doesNotMatch(result.messages, /0x[0-9a-fA-F]{40,}/);
    }
    if (script === "snapshot") {
      const snapshot = JSON.parse(fs.readFileSync(path.join(result.data, `${date}.json`), "utf8"));
      assert.deepEqual(snapshot.pools, []);
      assert.equal("settlement" in snapshot, false);
      assert.equal(result.json.at(-1)?.settlement, undefined);
      assert.doesNotMatch(result.messages, /0x[0-9a-fA-F]{64}/);
      assert.ok(!JSON.stringify(snapshot).includes("a".repeat(64)));
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(result.data, "index.json"), "utf8")).dates, [date]);
    }
  });
}

test("snapshot: malformed successful scout output cannot create a poisoned snapshot or index", () => {
  const result = run("snapshot", { env: { AGENT_PRIVATE_KEY: key }, body: { at: `${date}T07:00:00.000Z`, pools: [] } });
  assert.equal(result.status, 1, result.messages);
  assert.equal(fs.existsSync(result.data), false);
  assert.match(result.messages, /invalid.*scout|scout.*invalid/i);
  assert.equal(result.outputs.failure, "attention");
});

test("snapshot: malformed pool data cannot replace an existing snapshot", () => {
  const result = run("snapshot", {
    existing: true, env: { AGENT_PRIVATE_KEY: key, FORCE: "1" },
    body: { ...scout, pools: [{}], summary: { ...scout.summary, found: 1, unchecked: 1 } },
  });
  assert.equal(result.status, 1, result.messages);
  assert.equal(fs.readFileSync(path.join(result.data, `${date}.json`), "utf8"), "already captured\n");
  assert.equal(fs.existsSync(path.join(result.data, "index.json")), false);
});

test("snapshot: a complete nonempty scout fixture preserves pool observations", () => {
  const pool = {
    name: "Fixture / ETH", pool: "0x" + "c".repeat(64), token: "0x" + "d".repeat(40),
    createdAt: `${date}T06:00:00.000Z`, priceUsd: 0.1, liquidityUsd: 18000, volume24hUsd: 2500,
    safety: { verdict: "caution", failed: [], warnings: ["deployer"], unchecked: ["liquidity"] },
  };
  const capture = (extra: object, observed: object) => {
    const result = run("snapshot", { env: { AGENT_PRIVATE_KEY: key }, body: {
      ...scout, ...extra, pools: [observed], summary: { ...scout.summary, found: 1, checked: 1, caution: 1 },
    } });
    assert.equal(result.status, 0, result.messages);
    const bytes = fs.readFileSync(path.join(result.data, `${date}.json`));
    validateSnapshot("scout", bytes);
    return JSON.parse(bytes.toString());
  };
  const complete = capture({ source: "geckoterminal-new-pools" }, pool);
  assert.deepEqual(complete.pools, [pool]);
  assert.deepEqual([complete.listing, "partial" in complete, "note" in complete], ["geckoterminal-new-pools", false, false]);
  // A day read from the fallback listing must say so, and a missing market value stays unknown.
  const unpriced = { ...pool, priceUsd: null, volume24hUsd: null };
  const fallback = capture({ source: "geckoterminal-recent-volume", partial: true, note: "The new-pool listing was unavailable." }, unpriced);
  assert.deepEqual(fallback.pools, [unpriced]);
  assert.deepEqual([fallback.listing, fallback.partial, fallback.note],
    ["geckoterminal-recent-volume", true, "The new-pool listing was unavailable."]);
  const { listing: _listing, ...older } = complete;
  validateSnapshot("scout", Buffer.from(JSON.stringify(older)));
  for (const [extra, refused] of [[{ note: "0x" + "e".repeat(40) }, "scout.note"], [{ partial: "yes" }, "scout.partial"], [{ payer: "x" }, "scout has an unknown field"]] as const) {
    assert.throws(() => validateSnapshot("scout", Buffer.from(JSON.stringify({ ...complete, ...extra }))), { message: `Unsafe snapshot schema: ${refused}` });
  }
});

test("keep-warm: an unknown catalogue path is rejected before HTTP", () => {
  const result = run("keep-warm", { env: { AGENT_PRIVATE_KEY: key, WARM_PATH: "/api/not-registered" } });
  assert.equal(result.status, 1, result.messages);
  assert.deepEqual(result.calls, []);
});

test("snapshot: an existing snapshot is skipped without a wallet or HTTP", () => {
  const result = run("snapshot", { existing: true });
  assert.equal(result.status, 0, result.messages);
  assert.deepEqual(result.calls, []);
  assert.equal(fs.readFileSync(path.join(result.data, `${date}.json`), "utf8"), "already captured\n");
});


test("keep-warm: scheduled pauses skip without signing or spending; manual repairs still fail", () => {
  for (const scheduled of [true, false]) {
    const result = run("keep-warm", { paused: true, scheduled, env: { AGENT_PRIVATE_KEY: key } });
    assert.equal(result.status, scheduled ? 0 : 1, result.messages);
    assert.equal(result.calls.length, scheduled ? ENDPOINTS.length : 1);
    assert.equal(result.calls.some(call => call.signed), false);
    assert.equal(result.json.at(-1)?.tx, null);
    assert.equal(result.json.at(-1)?.budget?.spentUsdc, "0.000000");
    assert.equal(Boolean(result.json.at(-1)?.skipped), scheduled);
  }
});

const DAY = 86_400_000;
const tools = ENDPOINTS.map(endpoint => endpoint.tool);
/** A healthy rotation, listed from the endpoint that settled longest ago. */
const healthy = (order: string[] = tools) => Object.fromEntries(
  order.map((tool, index) => [tool, { settled: Date.now() - (order.length - index) * DAY, failed: 0 }]));
/** The tool whose endpoint received the signed call. */
const paid = (result: ReturnType<typeof run>) => {
  const path = result.json.at(-1)?.path;
  return ENDPOINTS.find(endpoint => endpoint.path === path)?.tool;
};
// Without --path, as the schedule runs it.
const rotate = (options: Parameters<typeof run>[1] = {}) => run("keep-warm", { ...options, rotation: true, env: { AGENT_PRIVATE_KEY: key } });

test("keep-warm: the first run follows the date and starts a complete record", () => {
  const result = rotate();
  assert.equal(result.status, 0, result.messages);
  assert.equal(result.calls.filter(call => call.signed).length, 1);
  const today = ENDPOINTS[Math.floor(Date.now() / DAY) % ENDPOINTS.length].tool;
  assert.equal(paid(result), today);
  assert.deepEqual(Object.keys(result.record!), tools);
  assert.ok(Date.now() - result.record![today].settled < 60_000);
  const waiting = tools.filter(tool => tool !== today).map(tool => Math.round((Date.now() - result.record![tool].settled) / DAY));
  assert.deepEqual(waiting.sort((a, b) => a - b), Array.from({ length: tools.length - 1 }, (_, index) => index + 1));
});

test("keep-warm: whoever settled longest ago is next, and one run pays once", () => {
  const order = [...tools].reverse();
  const result = rotate({ record: healthy(order) });
  assert.equal(result.status, 0, result.messages);
  assert.equal(paid(result), order[0]);
  assert.equal(result.calls.filter(call => call.signed).length, 1);
  assert.ok(result.record![order[0]].settled > result.record![order.at(-1)!].settled);
});

test("keep-warm: a failed call steps aside for others, then goes first again", () => {
  const failing = rotate({ record: healthy(), paidStatus: 502 });
  assert.equal(failing.status, 1, failing.messages);
  assert.equal(paid(failing), tools[0]);
  assert.equal(failing.outputs.failure, "temporary");
  // The job as a whole settled yesterday, so this failure can wait.
  assert.equal(failing.outputs.since, new Date(failing.record![tools.at(-1)!].settled).toISOString());

  const next = rotate({ record: failing.record! });
  assert.equal(next.status, 0, next.messages);
  assert.equal(paid(next), tools[1]);

  // Four days on, a second failure counts since this endpoint's own settlement:
  // the others are fine, but its listing is running out.
  const later = failing.record!;
  for (const entry of Object.values(later)) { entry.settled -= 4 * DAY; if (entry.failed) entry.failed -= 4 * DAY; }
  const again = rotate({ record: later, offline: true });
  assert.equal(again.status, 1, again.messages);
  assert.deepEqual(again.outputs, { failure: "temporary", since: new Date(later[tools[0]].settled).toISOString() });
  assert.ok(Date.now() - again.record![tools[0]].failed < 60_000);
});

test("keep-warm: a paused endpoint gives its turn to the next in line", () => {
  const record = healthy(["get_base_gas", ...tools.filter(tool => tool !== "get_base_gas")]);
  const result = rotate({ record, paused: ["/api/gas"] });
  assert.equal(result.status, 0, result.messages);
  assert.deepEqual(result.calls.map(call => call.signed), [false, false, true]);
  assert.equal(paid(result), tools[0]);
  assert.deepEqual(result.record!.get_base_gas, record.get_base_gas);
});

test("snapshot: a failure reports when the newest published snapshot was taken", () => {
  const published = { "2026-11-02": { at: "2026-11-02T18:00:00.000Z" }, "2026-11-03": { at: "2026-11-03T09:30:00.000Z" } };
  const failed = run("snapshot", { env: { AGENT_PRIVATE_KEY: key }, paidStatus: 502, published });
  assert.deepEqual(failed.outputs, { failure: "temporary", since: "2026-11-03T09:30:00.000Z" });
  const first = run("snapshot", { env: { AGENT_PRIVATE_KEY: key }, paidStatus: 502 });
  assert.deepEqual(first.outputs, { failure: "temporary", since: "" });
});

test("snapshot: text from strangers and new API fields cannot make a paid capture unpublishable", () => {
  const pool = {
    name: "me@example.com / WETH", pool: "0x" + "c".repeat(64), token: "0x" + "d".repeat(40),
    createdAt: `${date}T06:00:00.000Z`, priceUsd: 0.1, volume24hUsd: 2500, liquidityUsd: 18000, holders: 12,
    safety: { verdict: "caution", failed: [], warnings: ["deployer", "owner 0x" + "e".repeat(40)], unchecked: ["liquidity"], score: 3 },
  };
  const result = run("snapshot", { env: { AGENT_PRIVATE_KEY: key }, body: {
    ...scout, pools: [pool, { ...pool, name: "Plain / WETH", safety: null }], summary: { ...scout.summary, found: 2, checked: 1, unchecked: 1, caution: 1 },
  } });
  assert.equal(result.status, 0, result.messages);
  const bytes = fs.readFileSync(path.join(result.data, `${date}.json`));
  validateSnapshot("scout", bytes);
  const { holders, safety: { score, ...safety }, ...published } = pool;
  assert.deepEqual(JSON.parse(bytes.toString()).pools, [
    { ...published, name: "[redacted]", safety: { ...safety, warnings: ["deployer", "[redacted]"] } },
    { ...published, name: "Plain / WETH", safety: null },
  ]);
});
