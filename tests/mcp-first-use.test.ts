import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { afterEach, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { generatePrivateKey } from "viem/accounts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAgentTollServer } from "../mcp/server.js";
import { ENDPOINT_MANIFEST } from "../src/endpoint-manifest.js";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const quote = {
  x402Version: 2, resource: { url: "https://agenttoll.app/api/price/eth" },
  accepts: [{ scheme: "exact", network: "eip155:84532", amount: "1000", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    payTo: "0xe55359021a6a22d8385b827405991c56075f56f8", maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" } }],
};

async function connect(t: TestContext, privateKey?: string) {
  const server = createAgentTollServer({ network: "base-sepolia", privateKey });
  const client = new Client({ name: "first-use", version: "1.0.0" });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  t.after(async () => { await client.close(); await server.close(); });
  return { client, async call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
    return { failed: result.isError === true, text: result.content[0].text };
  } };
}

test("a misspelled argument is refused before any request, not charged with default values", async (t) => {
  let requests = 0;
  globalThis.fetch = async () => { requests++; return Response.json({}); };
  const mcp = await connect(t, generatePrivateKey());
  for (const [name, args] of [
    ["watch_new_tokens", { cursor: "2026-08-05T13:01:33Z" }],
    ["get_new_token_radar", { min_liquidity: 50000 }],
    ["get_market_brief", { symbol: "sol" }],
  ] as const) {
    const result = await mcp.call(name, args);
    assert.equal(result.failed, true, name);
    assert.match(result.text, new RegExp(Object.keys(args)[0]), name);
  }
  assert.equal(requests, 0);
});

test("the quote tool names every path and passes on why the API refused", async (t) => {
  globalThis.fetch = async () => Response.json({ error: "This endpoint is temporarily unavailable. No payment was processed." }, { status: 503 });
  const mcp = await connect(t);
  const { tools } = await mcp.client.listTools();
  const { description } = tools.find(tool => tool.name === "get_payment_quote")!.inputSchema.properties!.path as { description: string };
  const unknown = await mcp.call("get_payment_quote", { path: "/api/base/token-safety/eth" });
  for (const { path } of ENDPOINT_MANIFEST) {
    assert.ok(description.includes(path), path);
    assert.ok(unknown.text.includes(path), path);
  }
  assert.match((await mcp.call("get_payment_quote", { path: "/api/gas" })).text, /HTTP 503\. This endpoint is temporarily unavailable/);
});

test("a refused payment returns its reason, not the whole quote again", async (t) => {
  let refusal: object = {};
  globalThis.fetch = async (input, init) => new Request(input, init).headers.has("payment-signature")
    ? Response.json(refusal, { status: 402 })
    : new Response(null, { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(quote)).toString("base64") } });
  const mcp = await connect(t, generatePrivateKey());
  for (const [body, expected] of [
    [{ ...quote, error: "insufficient_funds" }, /refused \(insufficient_funds\)\. The paying wallet needs USDC/],
    [{ error: "Payment was declined at settlement; no data was returned", code: "PAYMENT_DECLINED", paymentOutcome: "declined", reason: "invalid_transaction_state" }, /refused \(invalid_transaction_state\)\.$/],
  ] as const) {
    refusal = body;
    const { failed, text } = await mcp.call("get_price", { symbol: "eth" });
    assert.equal(failed, true);
    assert.match(text, expected);
    assert.doesNotMatch(text, /x402Version/);
  }
});

test("an error without the API's own reason says whether a signed payment can still settle", async (t) => {
  const page = "<html>Bad Gateway</html>";
  for (const [signed, status, body, expected] of [
    [true, 504, "", /returned 504: .*0\.001000 USDC payment was already signed and may still settle\. Check the wallet/],
    [true, 502, page, /returned 502: .*may still settle.*"paymentOutcome":"unknown","retryable":false/],
    [true, 402, "{}", /returned 402: .*may still settle/],
    [true, 502, JSON.stringify({ error: "Bad Gateway", retryable: true }), /may still settle.*"paymentOutcome":"unknown","retryable":false/],
    [true, 402, JSON.stringify({ error: "Gateway failure" }), /may still settle/],
    [false, 502, page, /returned 502: <html>Bad Gateway<\/html>$/],
  ] as const) {
    globalThis.fetch = async (input, init) => new Request(input, init).headers.has("payment-signature") === signed
      ? new Response(body, { status, headers: { "content-type": "text/html" } })
      : new Response(null, { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(quote)).toString("base64") } });
    const { failed, text } = await (await connect(t, generatePrivateKey())).call("get_price", { symbol: "eth" });
    assert.equal(failed, true);
    assert.match(text, expected);
  }
});

test("only correlated API errors retain retry advice after signing", async (t) => {
  const body = { error: "Upstream data is unavailable", code: "UPSTREAM_UNAVAILABLE", requestId: "test", retryable: true };
  const mcp = await connect(t, generatePrivateKey());
  for (const id of ["wrong", "test"]) {
    globalThis.fetch = async (input, init) => new Request(input, init).headers.has("payment-signature")
      ? Response.json(body, { status: 502, headers: { "x-request-id": id } })
      : new Response(null, { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(quote)).toString("base64") } });
    const { failed, text } = await mcp.call("get_price", { symbol: "eth" });
    assert.equal(failed, true);
    assert.match(text, id === "test" ? /"retryable":true/ : /may still settle.*"retryable":false/);
  }
});

test("only the free tools are marked read-only and the server explains what costs money", async (t) => {
  const mcp = await connect(t);
  assert.match(mcp.client.getInstructions() ?? "", /get_payment_quote and get_payment_budget are free/);
  for (const tool of (await mcp.client.listTools()).tools) {
    assert.equal(tool.annotations?.readOnlyHint === true, tool.name.startsWith("get_payment_"), tool.name);
  }
});

function start(env: Record<string, string>) {
  const entry = fileURLToPath(new URL("../mcp/server.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", entry], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  });
  let output = "";
  return new Promise<{ ready: boolean; output: string }>(resolve => {
    child.stderr.on("data", data => { output += data; if (output.includes("server ready")) child.kill(); });
    child.on("exit", () => resolve({ ready: output.includes("server ready"), output }));
  });
}

test("skipped settings and a key without 0x start the server; a bad key is named but never repeated", async () => {
  const key = generatePrivateKey();
  const blank = Object.fromEntries(["URL", "NETWORK", "RECIPIENT", "BUDGET_USDC", "MAX_PER_CALL_USDC", "TIMEOUT_MS"].map(name => [`AGENTTOLL_${name}`, " "]));
  const [skipped, bare, short, network] = await Promise.all([
    start({ ...blank, AGENT_PRIVATE_KEY: "" }), start({ AGENT_PRIVATE_KEY: key.slice(2) }),
    start({ AGENT_PRIVATE_KEY: key.slice(0, -1) }), start({ AGENTTOLL_NETWORK: "ethereum" }),
  ]);
  assert.match(skipped.output, /quote-only mode/);
  assert.match(bare.output, /payments enabled/);
  assert.equal(short.ready, false);
  assert.match(short.output, /could not start: AGENT_PRIVATE_KEY must be 64 hexadecimal digits/);
  assert.ok(!short.output.includes(key.slice(2, -1)));
  assert.match(network.output, /could not start: Payment network must be base or base-sepolia\./);
});
