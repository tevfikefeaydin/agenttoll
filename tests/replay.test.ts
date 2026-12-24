import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../public/run.html", import.meta.url), "utf8");
const script = readFileSync(new URL("../public/run.js", import.meta.url), "utf8");

test("static replay omits wallet and transaction identifiers", () => {
  // Keep failure output free of any identifiers introduced by a regression.
  assert.ok(!/0x[a-f0-9]{4}|[a-f0-9]{40}|\/tx\/|basescan|settlement links/i.test(html + script));
  assert.ok(html.includes("static, illustrative replay"));
  for (const source of [html, script]) {
    assert.equal(source.split("tx [redacted]").length - 1, 2);
  }
});

test("replay shows complete findings that wrap on a phone", () => {
  for (const finding of ["Static analysis found no trap, but a live buy/sell could not be simulated",
    "either too new to be indexed or was deployed at genesis", "its behaviour cannot be audited"]) {
    assert.ok(script.includes(finding + '"'), finding);
  }
  assert.match(html, /pre\.screen \{[^}]*white-space: pre-wrap;/);
  assert.match(html, /<header class="site-header"[\s\S]*<main>[\s\S]*<h1/);
});

test("replay supports reduced motion, restart, pause, resume and show all", () => {
  const clicks = new Map<string, () => void>();
  const links = new Set<string>();
  const screen = { textContent: "", appendChild(node: { textContent: string }) {
    this.textContent += node.textContent;
  } };
  const toggle = { textContent: "" };
  const restart = { hidden: false };
  const newTabs = new Set<string>();
  const document = {
    getElementById(id: string) {
      assert.ok(html.includes('id="' + id + '"'));
      if (id === "screen") return screen;
      return Object.assign(id === "toggle" ? toggle : id === "restart" ? restart : {}, {
        addEventListener(event: string, callback: () => void) {
          assert.equal(event, "click");
          clicks.set(id, callback);
        },
      });
    },
    createTextNode: (textContent: string) => ({ textContent }),
    createElement: () => ({
      textContent: "", remove() {},
      appendChild(node: { href?: string; target?: string }) {
        if (node.href) links.add(node.href);
        if (node.href && node.target === "_blank") newTabs.add(node.href);
      },
    }),
  };
  runInNewContext(script, {
    document, window: { matchMedia: () => ({ matches: true }) },
    setTimeout: () => 1, clearTimeout() {},
  });
  const full = screen.textContent;
  assert.ok(full.includes("HTTP 402") && full.includes("HTTP 200") && full.includes("HIGH-RISK"));
  assert.equal(links.size, 2);
  for (const link of links) assert.ok(link.startsWith("https://") && html.includes('href="' + link + '"'));
  assert.deepEqual([...newTabs], [...links].filter(link => link !== "https://agenttoll.app"));
  // When it ends, "Replay" already starts over, so a second button would do the same.
  assert.equal(toggle.textContent, "Replay");
  assert.equal(restart.hidden, true);
  clicks.get("restart")!();
  assert.equal(restart.hidden, false);
  assert.ok(screen.textContent.length < full.length);
  clicks.get("toggle")!();
  assert.equal(toggle.textContent, "Play");
  clicks.get("toggle")!();
  assert.equal(toggle.textContent, "Pause");
  clicks.get("skip")!();
  assert.equal(toggle.textContent, "Replay");
  assert.equal(restart.hidden, true);
  assert.ok(screen.textContent === full);
});
