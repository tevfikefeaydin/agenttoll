import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const scripts = ["..", "scripts"].join("/");
const { decide } = await import(`${scripts}/schedule-alert.mjs`);
const { isTemporary, isPublicText } = await import(`${scripts}/automation-result.mjs`);
const DAY = 86_400_000;
const start = Date.parse("2026-10-01T09:00:00Z");

/** Days on which a job that last succeeded on day 0 mails its owner while it keeps failing. */
function alertDays(failure: string, days: number, tolerateDays = 2) {
  const alerts: number[] = [];
  for (let day = 1; day <= days; day++) {
    // GitHub starts scheduled runs hours apart from one day to the next.
    const now = start + day * DAY + (day % 3) * 5 * 3_600_000;
    const lastAlert = alerts.length ? start + alerts.at(-1)! * DAY + (alerts.at(-1)! % 3) * 5 * 3_600_000 : NaN;
    if (decide({ failure, tolerateDays, now, lastSuccess: start, lastAlert }) === "alert") alerts.push(day);
  }
  return alerts;
}

test("a passing outage is quiet until it lasts; a real problem is reported at once; both repeat weekly", () => {
  assert.deepEqual(alertDays("temporary", 1), []);
  assert.deepEqual(alertDays("temporary", 6), [2]);
  assert.deepEqual(alertDays("temporary", 20, 3), [3, 10, 17]);
  assert.deepEqual(alertDays("attention", 6), [1]);
  assert.deepEqual(alertDays("attention", 20), [1, 8, 15]);
});

test("a success ends an incident, and unknown facts never silence one", () => {
  const known = { failure: "attention", tolerateDays: 2, now: start + 3 * DAY, lastSuccess: start + 2 * DAY, lastAlert: start + DAY };
  assert.equal(decide(known), "alert", "the last alert was about an earlier incident");
  assert.equal(decide({ ...known, lastSuccess: start }), "reported");
  assert.equal(decide({ ...known, lastSuccess: start, lastAlert: NaN }), "alert");
  assert.equal(decide({ ...known, lastSuccess: NaN }), "alert");
  assert.equal(decide({ ...known, failure: "temporary", lastSuccess: NaN }), "alert");
  assert.equal(decide({ ...known, failure: "temporary", tolerateDays: NaN }), "alert");
});

test("only network, rate-limit and server trouble counts as temporary", () => {
  for (const status of [429, 500, 502, 503, 504]) assert.equal(isTemporary({ status }), true, String(status));
  for (const status of [200, 302, 400, 402, 403, 404]) assert.equal(isTemporary({ status }), false, String(status));
  for (const error of [new TypeError("fetch failed"), new TypeError("terminated"), new DOMException("slow", "TimeoutError"),
    new Error("Payment timed out; inspect the payment budget before retrying.")]) assert.equal(isTemporary({ error }), true, error.message);
  for (const error of [new TypeError("x is not a function"), new Error("Insufficient remaining payment budget."), undefined]) {
    assert.equal(isTemporary({ error }), false);
  }
});

test("public text refuses e-mail addresses, wallet addresses and hashes", () => {
  for (const text of ["Plain / WETH", "0x1234", "deployer"]) assert.equal(isPublicText(text), true, text);
  for (const text of ["me@example.com", "0x" + "a".repeat(40), "B".repeat(64), 7, null]) assert.equal(isPublicText(text), false);
});

test("the CLI turns red only when the decision says so, and explains itself", async t => {
  const directory = await mkdtemp(join(tmpdir(), "schedule-alert-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
  const run = (env: Record<string, string>, runs: unknown[] | number = []) => {
    const mock = `globalThis.fetch = async (url, init) => {
      if (url !== "https://api.example/repos/o/r/actions/workflows/snapshot.yml/runs?event=schedule&status=failure&per_page=1" ||
        init.headers.Authorization !== "Bearer t") throw new Error("Unexpected request");
      return ${typeof runs === "number" ? `new Response("", { status: ${runs} })` : `Response.json({ workflow_runs: ${JSON.stringify(runs)} })`};
    };`;
    return spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(mock)}`,
      fileURLToPath(new URL(`${scripts}/schedule-alert.mjs`, import.meta.url))], { encoding: "utf8", timeout: 8000, env: {
      ...process.env, NODE_OPTIONS: "", GITHUB_API_URL: "https://api.example", GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "t",
      GITHUB_WORKFLOW: "Daily scout snapshot", GITHUB_WORKFLOW_REF: "o/r/.github/workflows/snapshot.yml@refs/heads/main",
      GITHUB_STEP_SUMMARY: join(directory, "summary"), TOLERATE_DAYS: "2", FAILURE: "", SINCE: ago(1), ...env,
    } });
  };
  const check = (result: ReturnType<typeof run>, status: number, text: RegExp) => {
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.match(result.stdout, status ? /^::error title=Daily scout snapshot failed::/m : /^::warning title=Daily scout snapshot failed::/m);
    assert.match(result.stdout, text);
  };
  check(run({ FAILURE: "temporary" }), 0, /next scheduled run tries again/);
  check(run({ FAILURE: "temporary", SINCE: ago(2) }), 1, /looks temporary/);
  check(run({ FAILURE: "attention" }), 1, /needs to look/);
  check(run({ FAILURE: "attention", SINCE: ago(4) }, [{ created_at: ago(3) }]), 0, /Already reported/);
  check(run({ FAILURE: "attention", SINCE: ago(9) }, [{ created_at: ago(8) }]), 1, /next reminder/);
  // A step that crashed before it could explain itself, or no answer about earlier alerts.
  check(run({ SINCE: "" }, [{ created_at: ago(1) }]), 1, /last success is unknown/);
  check(run({ FAILURE: "attention", SINCE: ago(4) }, 503), 1, /Earlier alerts are unknown \(HTTP 503\)/);
  assert.match(await readFile(join(directory, "summary"), "utf8"), /Last success: \d{4}-\d\d-\d\d\./);
});

test("every scheduled job hands its failure to the alert decision, and manual runs fail as usual", async () => {
  for (const [file, step, days] of [["snapshot", "capture", 2], ["stats-snapshot", "capture", 3], ["keep-warm", "warm", 3]] as const) {
    const workflow = (await readFile(new URL(`../.github/workflows/${file}.yml`, import.meta.url), "utf8")).replaceAll("\r", "");
    const judged = workflow.slice(workflow.indexOf(`id: ${step}\n`));
    assert.match(judged, /^id: \w+\n +#.*\n +continue-on-error: \$\{\{ github\.event_name == 'schedule' \}\}\n +run: node scripts\//, file);
    assert.equal(workflow.match(/continue-on-error/g)?.length, 1, file);
    assert.match(workflow, /\n {2}actions: read/, file);
    assert.ok(workflow.endsWith(`        if: github.event_name == 'schedule' && steps.${step}.outcome == 'failure'
        run: node scripts/schedule-alert.mjs
        env:
          FAILURE: \${{ steps.${step}.outputs.failure }}
          SINCE: \${{ steps.${step}.outputs.since }}
          TOLERATE_DAYS: "${days}"
          GITHUB_TOKEN: \${{ github.token }}
`), file);
  }
});
