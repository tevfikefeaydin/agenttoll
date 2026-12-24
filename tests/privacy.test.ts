import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { getBaseTokenPrice } from "../src/services/basetoken.js";
import { getPortfolio } from "../src/services/portfolio.js";
import { getPrice } from "../src/services/prices.js";
import { STORE_LIMITS } from "../src/usage-archive-store.js";

test("a failed lookup is logged without the wallet, token or symbol that was asked for", async (t) => {
  const wallet = `0x${"c0ffee".repeat(6)}beef`, token = `0x${"dead01".repeat(6)}beef`;
  const lines: string[] = [];
  t.mock.method(console, "warn", (line: string) => { lines.push(line); });
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    throw new Error(`refused ${String(input)} {"body":${String(init?.body)}}`);
  });
  await assert.rejects(getPortfolio(wallet));
  await assert.rejects(getBaseTokenPrice(token));
  await assert.rejects(getPrice("secretcoin"));
  for (const label of ["portfolio", "base token", "price"]) {
    assert.ok(lines.some(line => JSON.parse(line).allSourcesFailed === label), label);
  }
  assert.doesNotMatch(lines.join("\n"), /c0ffee|dead01|secretcoin/i);
});

test("the privacy notice states the archive's real limits", () => {
  const notice = readFileSync("public/privacy.html", "utf8").replace(/\s+/g, " ");
  assert.ok(notice.includes(`bounded to ${STORE_LIMITS.maxEntries.toLocaleString("en-US")} records and ${STORE_LIMITS.maxBytes / 1024 ** 2} MB`));
  assert.ok(notice.includes(`up to ${STORE_LIMITS.retentionDays} days after collection`));
});
