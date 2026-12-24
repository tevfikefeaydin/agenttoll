import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = "../scripts/public-stats.mjs";
const { projectStats, captureStats } = await import(script);
const baseline = {
  schemaVersion: 2, network: "base", tollsCollected: 10, revenueUsdc: 0.1,
  uniquePayers: 5, externalPayers: 3, externalTolls: 6, externalRevenueUsdc: 0.06,
  firstTollAt: "2026-08-01T00:00:00Z", lastTollAt: "2026-08-05T00:00:00Z",
  at: "2026-08-06T00:00:00.000Z",
};
const { schemaVersion, ...fields } = baseline;
const api = {
  ...fields, truncated: false, payTo: "0x" + "a".repeat(40),
  topPayers: [{ address: "0x" + "b".repeat(40) }], payers: { private: true },
  blockHash: "0x" + "c".repeat(64), meta: { token: "private" },
};

test("publishes only versioned Base aggregates and accepts growth", () => {
  assert.deepEqual(projectStats(api, baseline), baseline);
  const growth = { tollsCollected: 11, revenueUsdc: 0.100001, at: "2026-08-07T00:00:00Z" };
  assert.deepEqual(projectStats({ ...api, ...growth, partial: false }, baseline), { ...baseline, ...growth });
});

test("rejects missing fields, malformed values, incomplete history and inconsistent totals", () => {
  for (const key of [...Object.keys(fields), "truncated"]) {
    assert.throws(() => projectStats({ ...api, [key]: undefined }, baseline));
  }
  for (const bad of [
    { truncated: true }, { truncated: 0 }, { partial: true }, { partial: "false" },
    { network: "base-sepolia" }, { revenueUsdc: Infinity }, { revenueUsdc: "0.1" },
    { revenueUsdc: 0.1000001 }, { externalPayers: -1 }, { uniquePayers: 5.5 },
    { tollsCollected: 2 ** 53 }, { externalRevenueUsdc: 1 }, { externalTolls: 11 },
    { uniquePayers: 11 }, { externalPayers: 6 }, { firstTollAt: "2026-02-30T00:00:00Z" },
    { lastTollAt: "2026-08-07T00:00:00Z" }, { at: "2026-08-07" }, { at: api.payTo },
  ]) assert.throws(() => projectStats({ ...api, ...bad }, baseline));
  for (const old of [null, {}, { ...baseline, schemaVersion: 1 }, { ...baseline, payers: {} }]) {
    assert.throws(() => projectStats(api, old));
  }
});

test("compares every cumulative metric and both ends of history", () => {
  for (const regression of [
    { tollsCollected: 9 }, { revenueUsdc: 0.09 }, { uniquePayers: 4 },
    { externalPayers: 2 }, { externalTolls: 5 }, { externalRevenueUsdc: 0.05 },
    { firstTollAt: "2026-08-02T00:00:00Z" }, { lastTollAt: "2026-08-04T00:00:00Z" },
    { at: "2026-08-05T12:00:00Z" },
  ]) assert.throws(() => projectStats({ ...api, ...regression }, baseline));
});

test("offline capture omits credentials, refuses redirects and preserves baseline on failure", async t => {
  const directory = await mkdtemp(join(tmpdir(), "public-stats-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "stats.json");
  const original = JSON.stringify(baseline);
  await writeFile(file, original);
  const headers = { "content-type": "application/json" };
  for (const response of [
    Response.redirect("https://example.invalid/"), Response.json(api, { status: 206 }),
    Response.json(api, { status: 500 }), new Response(JSON.stringify(api)),
    new Response('{"private":', { headers }),
    new Response('{"truncated":true,' + JSON.stringify(api).slice(1), { headers }),
    Response.json({ ...api, extra: 'x'.repeat(65536) }),
    Response.json({ ...api, partial: true }), Response.json({ ...api, externalPayers: 2 }),
  ]) {
    await assert.rejects(captureStats(file, async () => response), { message: "Public stats capture failed" });
    assert.equal(await readFile(file, "utf8"), original);
  }
  await captureStats(file, async (url: string, options: RequestInit) => {
    assert.equal(url, "https://agenttoll.app/api/stats");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.deepEqual(options.headers, { Accept: "application/json" });
    assert.ok(options.signal);
    return Response.json(api);
  });
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), baseline);
});

test("an unavailable service is asked again; an unexpected answer is not", async t => {
  const directory = await mkdtemp(join(tmpdir(), "public-stats-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "stats.json");
  const capture = async (answers: (() => Response | Promise<never>)[]) => {
    await writeFile(file, JSON.stringify(baseline));
    let asked = 0;
    const failure = await captureStats(file, async () => answers[Math.min(asked++, answers.length - 1)](), [0, 0])
      .then(() => null, ({ message, temporary, since }: { message: string; temporary: boolean; since: number }) => ({ message, temporary, since }));
    return { asked, failure };
  };
  const busy = () => Response.json({ error: "busy" }, { status: 503 });
  const partial = () => Response.json({ ...api, truncated: true });
  assert.deepEqual(await capture([busy, partial, () => Response.json(api)]), { asked: 3, failure: null });

  const failed = { message: "Public stats capture failed", since: Date.parse(baseline.at) };
  const offline = async () => { throw new TypeError("fetch failed"); };
  for (const answer of [busy, partial, offline]) {
    assert.deepEqual(await capture([answer]), { asked: 3, failure: { ...failed, temporary: true } });
  }
  for (const answer of [() => Response.json({ ...api, externalPayers: 2 }), () => new Response("{}"), () => Response.json(api, { status: 404 })]) {
    assert.deepEqual(await capture([answer]), { asked: 1, failure: { ...failed, temporary: false } });
  }
});

test("workflow gates preservation and publication on successful public capture", async () => {
  const workflow = await readFile(new URL("../.github/workflows/stats-snapshot.yml", import.meta.url), "utf8");
  assert.match(workflow, /node scripts\/public-stats\.mjs/);
  assert.match(workflow, /steps\.capture\.outcome == 'success'.*\r?\n +run: node scripts\/publish-snapshot\.mjs --capture stats/);
  assert.match(workflow, /steps\.preserve\.outcome == 'success'[\s\S]*node scripts\/publish-snapshot\.mjs --publish/);
  assert.doesNotMatch(workflow, /full[-_]rebuild|stats-snapshot\.mjs|secrets\.|npm run build/);
});
