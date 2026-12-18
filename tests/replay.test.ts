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

test("replay supports reduced motion, restart, pause, resume and show all", () => {
  const clicks = new Map<string, () => void>();
  const links = new Set<string>();
  const screen = { textContent: "", appendChild(node: { textContent: string }) {
    this.textContent += node.textContent;
  } };
  const toggle = { textContent: "" };
  const document = {
    getElementById(id: string) {
      assert.ok(html.includes('id="' + id + '"'));
      if (id === "screen") return screen;
      return Object.assign(id === "toggle" ? toggle : {}, {
        addEventListener(event: string, callback: () => void) {
          assert.equal(event, "click");
          clicks.set(id, callback);
        },
      });
    },
    createTextNode: (textContent: string) => ({ textContent }),
    createElement: () => ({
      textContent: "", remove() {},
      appendChild(node: { href?: string }) { if (node.href) links.add(node.href); },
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
  clicks.get("restart")!();
  assert.ok(screen.textContent.length < full.length);
  clicks.get("toggle")!();
  assert.equal(toggle.textContent, "Play");
  clicks.get("toggle")!();
  assert.equal(toggle.textContent, "Pause");
  clicks.get("skip")!();
  assert.equal(toggle.textContent, "Replay");
  assert.ok(screen.textContent === full);
});
