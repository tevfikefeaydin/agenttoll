import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { encodeAbiParameters, encodeEventTopics, parseAbiItem } from "viem";
import { getFreshPools } from "../src/services/fresh.js";
import { getTokenSafety } from "../src/services/safety.js";

const INITIALIZE = parseAbiItem("event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)");
const MODIFY_LIQUIDITY = parseAbiItem("event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)");
const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as `0x${string}`;
const ZERO = address(0);
const HEAD = 100_000;
let clock = Date.parse("2026-09-30T12:00:00Z");

function initialize(n: number, block = HEAD, hook = ZERO) {
  return {
    topics: encodeEventTopics({ abi: [INITIALIZE], eventName: "Initialize", args: { id: hash(n), currency0: ZERO, currency1: address(n) } }),
    data: encodeAbiParameters([{ type: "uint24" }, { type: "int24" }, { type: "address" }, { type: "uint160" }, { type: "int24" }], [3_000, 60, hook, 2n ** 96n, 0]),
    blockNumber: `0x${block.toString(16)}`,
    transactionHash: hash(n + 100),
  };
}

function liquidity(n: number, block = HEAD) {
  return {
    topics: encodeEventTopics({ abi: [MODIFY_LIQUIDITY], eventName: "ModifyLiquidity", args: { id: hash(n), sender: address(99) } }),
    data: encodeAbiParameters([{ type: "int24" }, { type: "int24" }, { type: "int256" }, { type: "bytes32" }], [-60, 60, 100n, hash(0)]),
    blockNumber: `0x${block.toString(16)}`,
    transactionHash: hash(n + 200),
  };
}

/** A chain whose head was mined just now. Returns the size of every log range read. */
function mockChain(t: TestContext, created: ReturnType<typeof initialize>[], modified: ReturnType<typeof liquidity>[] = [], blockSeconds = 0.2) {
  clock += 31_000;
  t.mock.method(Date, "now", () => clock);
  const ranges: number[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    // No provider knows a token this new: GoPlus says so, the others return 404.
    if (!init?.body) return String(input).includes("/token_security/") ? Response.json({ code: 1, result: {} }) : new Response(null, { status: 404 });
    const request = JSON.parse(String(init.body));
    let result: unknown;
    if (request.method === "eth_getBlockByNumber") {
      const number = request.params[0] === "latest" ? HEAD : Number(request.params[0]);
      const time = Math.floor(clock / 1000 - (HEAD - number) * blockSeconds);
      result = { number: `0x${number.toString(16)}`, timestamp: `0x${time.toString(16)}` };
    } else if (request.method === "eth_getTransactionByHash") result = { from: address(99) };
    else if (request.method === "eth_getCode") result = "0x";
    else if (request.method === "eth_getTransactionCount" || request.method === "eth_getBalance") result = "0x3";
    else if (request.method === "eth_getLogs") {
      const query = request.params[0];
      // The provider advances to HEAD + 1 after the head was captured. A
      // request for latest would expose both newer pools and newer funding.
      const upper = query.toBlock === "latest" ? HEAD + 1 : Number(query.toBlock);
      const logs = query.topics[0] === encodeEventTopics({ abi: [INITIALIZE], eventName: "Initialize" })[0] ? created : modified;
      result = logs.filter(log => Number(log.blockNumber) >= Number(query.fromBlock) && Number(log.blockNumber) <= upper);
      ranges.push(upper - Number(query.fromBlock) + 1);
    } else throw new Error(`Unexpected RPC method: ${request.method}`);
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  });
  return ranges;
}

test("fresh pools and funding remain at the captured head when the chain advances", async (t) => {
  mockChain(t, [initialize(1), initialize(2, HEAD + 1)], [liquidity(1, HEAD + 1)]);
  const result = await getFreshPools("1", "50");
  assert.equal(result.headBlock, HEAD);
  assert.equal(result.pools.length, 1, "A pool from the next block must wait for the next observation");
  assert.equal(result.pools[0].block, HEAD);
  assert.equal(result.pools[0].ageSeconds, 0);
  assert.equal(result.pools[0].createdAt, new Date(clock).toISOString());
  assert.equal(result.pools[0].funded, false, "Next-block liquidity must not leak into this observation");
});

for (const blockSeconds of [0.2, 2]) {
  test(`ages and windows are real minutes on a chain with ${blockSeconds}s blocks`, async (t) => {
    const ages = [30, 240, 540, 3_300];
    const block = (age: number) => HEAD - age / blockSeconds;
    const ranges = mockChain(t, [...ages, 3_900].map((age, i) => initialize(20 + i, block(age))),
      ages.map((age, i) => liquidity(20 + i, block(age))), blockSeconds);

    const hour = await getFreshPools("60", "50");
    assert.deepEqual(hour.pools.map(pool => pool.ageSeconds), ages);
    assert.deepEqual(hour.pools.map(pool => pool.createdAt), ages.map(age => new Date(clock - age * 1000).toISOString()));
    assert.ok(hour.pools.every(pool => pool.funded), "Funding is read over the same hour");
    assert.deepEqual((await getFreshPools("10", "50")).pools.map(pool => pool.ageSeconds), [30, 240, 540]);
    assert.ok(Math.max(...ranges) <= 2_000, "Public RPCs refuse longer log ranges");
  });
}

test("a token found here can be checked for safety right away", async (t) => {
  mockChain(t, [initialize(70)]);
  const { pools: [pool] } = await getFreshPools("1", "50");
  const safety = await getTokenSafety(pool.token!);
  assert.equal(safety.verdict, "caution");
  assert.deepEqual([safety.deployer?.basis, safety.deployer?.address, safety.deployer?.txCount], ["pool-opener", address(99), 3]);
  assert.ok(safety.unchecked.includes("honeypot"), "what could not be measured stays unchecked");
});

test("a used wallet that opened the pool counts only once it has been screened", async (t) => {
  const inspect = async (n: number, screening: object) => {
    mockChain(t, [initialize(n)]);
    const chain = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
      if (input.includes("/address_security/")) return Response.json(input.includes(address(99)) ? screening : { code: 1, result: {} });
      if (init?.body && JSON.parse(String(init.body)).method === "eth_getTransactionCount") return Response.json({ result: "0xc8" });
      return chain(input, init);
    });
    return getTokenSafety(address(n));
  };
  const clean = Object.fromEntries(["cybercrime", "money_laundering", "financial_crime", "phishing_activities", "stealing_attack",
    "blackmail_activities", "malicious_mining_activities", "fake_token", "gas_abuse", "darkweb_transactions", "reinit", "fake_kyc",
    "blacklist_doubt", "fake_standard_interface", "sanctioned", "mixer", "honeypot_related_address", "number_of_malicious_contracts_created"].map(key => [key, "0"]));
  await assert.rejects(inspect(71, { code: 4029 }), /No safety check could be completed/);
  const flagged = await inspect(72, { code: 1, result: { ...clean, phishing_activities: "1" } });
  assert.equal(flagged.verdict, "high-risk");
  assert.match(flagged.checks.find(({ id }) => id === "deployer")!.detail, /risk indicators for the pool opener: phishing_activities/);
});

test("a host that has fallen behind does not set the head", async (t) => {
  mockChain(t, [initialize(30, HEAD - 50)]);
  const answer = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const { method, params } = JSON.parse(String(init?.body));
    if (new URL(input).host !== "mainnet.base.org" || method !== "eth_getBlockByNumber") return answer(input, init);
    const outdated = { number: `0x${(HEAD - 1_500).toString(16)}`, timestamp: `0x${(clock / 1000 - 300).toString(16)}` };
    return Response.json({ jsonrpc: "2.0", id: 1, result: params[0] === "latest" ? outdated : null });
  });
  const result = await getFreshPools("1", "50");
  assert.equal(result.headBlock, HEAD);
  assert.deepEqual(result.pools.map(pool => pool.ageSeconds), [10]);
});

test("bespoke hook counts exclude the zero address and retain unique nonzero hooks", async (t) => {
  await t.test("one pool without a hook", async (sub) => {
    mockChain(sub, [initialize(3)]);
    const result = await getFreshPools("1", "50");
    assert.equal(result.pools[0].hook, ZERO);
    assert.equal(result.pools[0].hookPools, 1);
    assert.equal(result.summary.bespokeHooks, 0);
    assert.match(result.method, /zero hook address means there is no hook/i);
  });
  await t.test("unique and shared hook contracts", async (sub) => {
    const unique = address(50), shared = address(51);
    mockChain(sub, [initialize(4), initialize(5, HEAD, unique), initialize(6, HEAD, shared), initialize(7, HEAD, shared)]);
    const result = await getFreshPools("1", "50");
    assert.equal(result.summary.bespokeHooks, 1);
    assert.equal(result.pools.find(pool => pool.hook === unique)?.hookPools, 1);
    assert.equal(result.pools.find(pool => pool.hook === shared)?.hookPools, 2);
  });
});
