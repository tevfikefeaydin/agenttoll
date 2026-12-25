import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { requestContext, type RequestContext } from "../src/request-context.js";
import { baseRpc } from "../src/services/sources.js";

const HOSTS = ["mainnet.base.org", "base-rpc.publicnode.com", "base.meowrpc.com"];
let clock = Date.parse("2026-12-24T12:00:00Z");

/** Limits run 100 times faster, and `answer` decides per host; "hang" never answers. */
function mockHosts(t: TestContext, answer: (host: string) => unknown) {
  clock += 120_000; // past any rest an earlier test left behind
  t.mock.method(Date, "now", () => clock);
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms / 100);
    t.after(() => clearTimeout(timer));
    return controller.signal;
  });
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const host = new URL(String(input)).host;
    asked.push(host);
    const result = answer(host);
    if (result === "hang") {
      return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
    }
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  });
  return asked;
}

test("a host that hangs costs one wait, then is asked last for a minute", async (t) => {
  const asked = mockHosts(t, host => host === HOSTS[0] ? "hang" : "0x1");
  assert.equal(await baseRpc("eth_gasPrice"), "0x1");
  assert.equal(await baseRpc("eth_gasPrice"), "0x1");
  assert.deepEqual(asked, [HOSTS[0], HOSTS[1], HOSTS[1]]);
  clock += 60_000;
  await baseRpc("eth_gasPrice");
  assert.deepEqual(asked.slice(3), [HOSTS[0], HOSTS[1]]);
});

test("an unusable answer moves on to the next host without resting the first", async (t) => {
  const asked = mockHosts(t, host => host === HOSTS[0] ? null : "0x2");
  const usable = (value: unknown) => { if (value === null) throw new Error("missing"); };
  assert.equal(await baseRpc("eth_getBlockByNumber", [], usable), "0x2");
  assert.equal(await baseRpc("eth_getBlockByNumber", [], usable), "0x2");
  assert.deepEqual(asked, [HOSTS[0], HOSTS[1], HOSTS[0], HOSTS[1]]);
});

test("the request's own deadline is not held against a host", async (t) => {
  let allHang = false;
  const asked = mockHosts(t, host => allHang || host === HOSTS[0] ? "hang" : "0x1");
  await baseRpc("eth_gasPrice"); // only the first host earns its rest
  allHang = true;
  const signal = AbortSignal.timeout(1_000);
  const context = { requestId: "test", signal, upstreamCalls: 0, cacheHits: 0, cacheMisses: 0, coalescedLoads: 0 } satisfies RequestContext;
  await assert.rejects(requestContext.run(context, () => baseRpc("eth_gasPrice")));
  allHang = false;
  asked.length = 0;
  await baseRpc("eth_gasPrice");
  assert.deepEqual(asked, [HOSTS[1]]);
});
