import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const originalFetch = globalThis.fetch;
const previousWindow = (globalThis as any).window;
(globalThis as any).window = { location: { origin: "https://agenttoll.app" } };
await import("../web/demo.js");
const pay = (globalThis as any).window.agentTollPay;
afterEach(() => {
  globalThis.fetch = originalFetch;
  (globalThis as any).window = previousWindow;
});

const API = "https://agenttoll.app";
const ENDPOINT = "/api/price/eth";
const RECIPIENT = "0xe55359021a6a22d8385b827405991c56075f56f8";

function quote(testnet = false, changes: Record<string, unknown> = {}) {
  return {
    x402Version: 2,
    resource: { url: API + ENDPOINT },
    accepts: [{
      scheme: "exact", network: testnet ? "eip155:84532" : "eip155:8453",
      amount: "1000", payTo: RECIPIENT, maxTimeoutSeconds: 60,
      asset: testnet ? "0x036CbD53842c5426634e7929541eC2318f3dCF7e" : "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      extra: { name: testnet ? "USDC" : "USD Coin", version: "2" }, ...changes,
    }],
  };
}

function browser(options: {
  testnet?: boolean; signError?: string; accountError?: string; wrongChain?: boolean;
  contract?: boolean; liveQuote?: ReturnType<typeof quote>; status?: number; reason?: string;
  changeChainOnSign?: boolean; missingNetwork?: Error; addError?: Error; quoteStatus?: number; offline?: boolean; lostAfterSigning?: boolean;
  settlement?: { status: number; body: object | null };
} = {}) {
  const account = privateKeyToAccount(generatePrivateKey());
  const shown: { html: string; tone: string }[] = [];
  const signatures: any[] = [];
  const codeAddresses: unknown[] = [];
  const walletRequests: string[] = [];
  const requests: Request[] = [];
  const added: unknown[] = [];
  let chainChecks = 0;
  let chainId = options.missingNetwork ? "0x1" : options.testnet ? "0x14a34" : "0x2105";
  const provider = {
    async request({ method, params }: { method: string; params?: any[] }) {
      walletRequests.push(method);
      if (method === "eth_requestAccounts") {
        if (options.accountError) throw new Error(options.accountError);
        return [account.address];
      }
      if (method === "eth_chainId") {
        chainChecks++;
        return options.wrongChain || (options.changeChainOnSign && chainChecks > 1) ? "0x1" : chainId;
      }
      if (method === "wallet_switchEthereumChain") {
        if (options.missingNetwork && !added.length) throw options.missingNetwork;
        chainId = params?.[0].chainId;
        return null;
      }
      if (method === "wallet_addEthereumChain") {
        if (options.addError) throw options.addError;
        added.push(params);
        return null;
      }
      if (method === "eth_getCode") { codeAddresses.push(params?.[0]); return options.contract ? "0x6000" : "0x"; }
      if (method === "eth_signTypedData_v4") {
        const data = JSON.parse(params?.[1]);
        if (options.signError) throw new Error(options.signError);
        signatures.push(data);
        return account.signTypedData(data);
      }
      throw new Error(`Unexpected wallet method ${method}`);
    },
  };
  (globalThis as any).window = { ethereum: provider, location: { origin: API } };
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    assert.equal(new URL(request.url).origin, API, "Browser must not use an external RPC");
    if (options.offline) throw new TypeError("Failed to fetch");
    if (options.quoteStatus) return new Response("<html>Bad gateway</html>", { status: options.quoteStatus });
    if (!request.headers.has("payment-signature")) {
      return new Response(null, { status: 402, headers: {
        "payment-required": Buffer.from(JSON.stringify(options.liveQuote ?? quote(options.testnet))).toString("base64"),
      } });
    }
    if (options.lostAfterSigning) throw new TypeError("Failed to fetch");
    if (options.settlement) return Response.json(options.settlement.body, { status: options.settlement.status });
    if (options.status && options.status !== 200) return new Response(null, {
      status: options.status,
      headers: { "payment-required": Buffer.from(JSON.stringify({ ...quote(options.testnet), error: options.reason })).toString("base64") },
    });
    return Response.json({ symbol: "eth", usd: 2000 });
  };
  return {
    account, signatures, codeAddresses, shown, walletRequests, requests, added,
    show: (html: string, tone: string) => { shown.push({ html, tone }); },
  };
}

test("signature verification errors render a useful error instead of a catch-scope ReferenceError", async () => {
  const fixture = browser({ signError: "invalid_signature", contract: true });
  await assert.doesNotReject(pay(API + ENDPOINT, fixture.show, { quote: quote() }));
  assert.equal(fixture.shown.at(-1)?.tone, "err");
  assert.match(fixture.shown.at(-1)?.html ?? "", /facilitator|signature/i);
  assert.deepEqual(fixture.codeAddresses, [fixture.account.address]);
});

test("a Base Sepolia quote selects and signs for Base Sepolia", async () => {
  const fixture = browser({ testnet: true });
  await pay(API + ENDPOINT, fixture.show, { quote: quote(true) });
  assert.equal(fixture.shown.at(-1)?.tone, "ok");
  assert.equal(fixture.signatures.length, 1);
  assert.equal(Number(fixture.signatures[0].domain.chainId), 84532);
  assert.equal(fixture.signatures[0].message.to.toLowerCase(), RECIPIENT);
  assert.equal(fixture.signatures[0].message.value, "1000");
});

test("a changed quote is rejected before the wallet is asked to sign", async () => {
  const fixture = browser({ liveQuote: quote(false, { amount: "900" }) });
  await pay(API + ENDPOINT, fixture.show, { quote: quote() });
  assert.equal(fixture.shown.at(-1)?.tone, "err");
  assert.match(fixture.shown.at(-1)?.html ?? "", /changed|quote/i);
  assert.equal(fixture.signatures.length, 0);
});

test("wallet account cancellation returns an actionable message", async () => {
  const fixture = browser({ accountError: "4001 user denied connection" });
  await assert.doesNotReject(pay(API + ENDPOINT, fixture.show, { quote: quote() }));
  assert.equal(fixture.shown.at(-1)?.tone, "err");
  assert.match(fixture.shown.at(-1)?.html ?? "", /rejected.*no payment/i);
  assert.equal(fixture.signatures.length, 0);
});

test("wallet signature cancellation returns a useful error without submitting payment", async () => {
  const fixture = browser({ signError: "4001 user rejected signature" });
  await assert.doesNotReject(pay(API + ENDPOINT, fixture.show, { quote: quote() }));
  assert.equal(fixture.shown.at(-1)?.tone, "err");
  assert.match(fixture.shown.at(-1)?.html ?? "", /no payment was submitted/i);
  assert.equal(fixture.signatures.length, 0);
});

test("insufficient USDC errors identify the quoted network", async () => {
  const fixture = browser({ testnet: true, signError: "insufficient USDC balance" });
  await pay(API + ENDPOINT, fixture.show, { quote: quote(true) });
  assert.equal(fixture.shown.at(-1)?.tone, "err");
  assert.match(fixture.shown.at(-1)?.html ?? "", /USDC on Base Sepolia/i);
});

test("a failed network switch never reaches signing", async () => {
  const fixture = browser({ testnet: true, wrongChain: true });
  await pay(API + ENDPOINT, fixture.show, { quote: quote(true) });
  assert.equal(fixture.shown.at(-1)?.tone, "err");
  assert.match(fixture.shown.at(-1)?.html ?? "", /still not on Base Sepolia/i);
  assert.equal(fixture.signatures.length, 0);
});

const coded = (message: string, details: object) => Object.assign(new Error(message), details);
const unknownNetwork = [
  ["code 4902", () => coded("Unrecognized chain ID", { code: 4902 })],
  ["a nested code 4902", () => coded("Internal error", { code: -32603, data: { originalError: { code: 4902 } } })],
] as const;
const networkSettings = {
  Base: { chainId: "0x2105", chainName: "Base", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: ["https://mainnet.base.org"], blockExplorerUrls: ["https://basescan.org"] },
  "Base Sepolia": { chainId: "0x14a34", chainName: "Base Sepolia", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: ["https://sepolia.base.org"], blockExplorerUrls: ["https://sepolia.basescan.org"] },
};
for (const [network, settings] of Object.entries(networkSettings)) for (const [reply, missing] of unknownNetwork) {
  test(`a wallet that answers ${reply} is offered ${network} with fixed settings, then switched and checked again`, async () => {
    const testnet = network === "Base Sepolia";
    const fixture = browser({ testnet, missingNetwork: missing() });
    await pay(API + ENDPOINT, fixture.show, { quote: quote(testnet) });
    assert.deepEqual(fixture.added, [[settings]]);
    assert.deepEqual(fixture.walletRequests, ["eth_requestAccounts", "eth_chainId", "wallet_switchEthereumChain", "wallet_addEthereumChain",
      "wallet_switchEthereumChain", "eth_chainId", "eth_chainId", "eth_signTypedData_v4"]);
    assert.equal(Number(fixture.signatures[0].domain.chainId), Number(settings.chainId));
    assert.equal(fixture.shown.at(-1)?.tone, "ok");
  });
}

test("a wallet that adds the network but stays on another one is never asked to sign", async () => {
  const fixture = browser({ missingNetwork: unknownNetwork[0][1](), wrongChain: true });
  const result = await pay(API + ENDPOINT, fixture.show, { quote: quote() });
  assert.equal(fixture.added.length, 1);
  assert.match(fixture.shown.at(-1)?.html ?? "", /still not on Base mainnet\..*Nothing was charged/s);
  assert.equal(fixture.walletRequests.includes("eth_signTypedData_v4"), false);
  assert.deepEqual(result, { status: "failed", authorizationPossible: false });
});

test("refusing to add the network says that nothing was charged", async () => {
  // Wallets word a refusal differently; the code is what they share.
  const fixture = browser({ missingNetwork: unknownNetwork[0][1](), addError: coded("Request cancelled", { code: 4001 }) });
  const result = await pay(API + ENDPOINT, fixture.show, { quote: quote() });
  assert.match(fixture.shown.at(-1)?.html ?? "", /You rejected the wallet request; no payment was submitted\..*Nothing was charged/s);
  assert.deepEqual(fixture.walletRequests, ["eth_requestAccounts", "eth_chainId", "wallet_switchEthereumChain", "wallet_addEthereumChain"]);
  assert.equal(fixture.requests.length, 0);
  assert.deepEqual(result, { status: "failed", authorizationPossible: false });
});

test("any other network error is not answered with a request to add a network", async () => {
  const fixture = browser({ missingNetwork: coded("Internal error", { code: -32603 }) });
  await pay(API + ENDPOINT, fixture.show, { quote: quote() });
  assert.equal(fixture.walletRequests.includes("wallet_addEthereumChain"), false);
  assert.match(fixture.shown.at(-1)?.html ?? "", /Nothing was charged/);
});

for (const [name, options, wording] of [
  ["a lost connection", { offline: true }, /could not be reached\. Check your internet connection\./],
  ["a server error", { quoteStatus: 502 }, /temporarily unavailable \(HTTP 502\)/],
  ["the request limit", { quoteStatus: 429 }, /Too many requests/],
] as const) {
  test(`${name} before signing is explained in plain words and charges nothing`, async () => {
    const fixture = browser(options);
    const result = await pay(API + ENDPOINT, fixture.show, { quote: quote() });
    assert.match(fixture.shown.at(-1)?.html ?? "", wording);
    assert.match(fixture.shown.at(-1)?.html ?? "", /Nothing was charged/);
    assert.doesNotMatch(fixture.shown.at(-1)?.html ?? "", /Failed to fetch|Expected a payment quote/);
    assert.deepEqual(result, { status: "failed", authorizationPossible: false });
  });
}

test("a network change while fetching the quote is caught at the signing boundary", async () => {
  const fixture = browser({ changeChainOnSign: true });
  await pay(API + ENDPOINT, fixture.show, { quote: quote() });
  assert.equal(fixture.shown.at(-1)?.tone, "err");
  assert.match(fixture.shown.at(-1)?.html ?? "", /changed network/i);
  assert.equal(fixture.signatures.length, 0);
});

for (const [name, change] of [
  ["unsupported network", { network: "eip155:1" }],
  ["untrusted recipient", { payTo: "0x0000000000000000000000000000000000000001" }],
  ["wrong asset", { asset: "0x0000000000000000000000000000000000000001" }],
  ["excessive price", { amount: "50000000" }],
] as const) {
  test(`${name} in the displayed quote is rejected before prompting a wallet`, async () => {
    const fixture = browser();
    await pay(API + ENDPOINT, fixture.show, { quote: quote(false, change) });
    assert.equal(fixture.shown.at(-1)?.tone, "err");
    assert.equal(fixture.walletRequests.length, 0);
    assert.equal(fixture.signatures.length, 0);
  });
}

test("a facilitator failure is shown as an error with the quoted network", async () => {
  const fixture = browser({ testnet: true, status: 402, reason: "insufficient balance" });
  await pay(API + ENDPOINT, fixture.show, { quote: quote(true) });
  assert.equal(fixture.shown.at(-1)?.tone, "err");
  assert.match(fixture.shown.at(-1)?.html ?? "", /Base Sepolia/i);
  assert.doesNotMatch(fixture.shown.at(-1)?.html ?? "", /nothing was charged/i);
});

test("a verified refusal quote still explains insufficient funds", async () => {
  const fixture = browser({ settlement: { status: 402, body: { ...quote(), error: "insufficient_funds" } } });
  const result = await pay(API + ENDPOINT, fixture.show, { quote: quote() });
  assert.match(fixture.shown.at(-1)?.html ?? "", /verification refused.*needs USDC on Base mainnet/);
  assert.equal(result?.authorizationPossible, true);
});

for (const [name, settlement, wording] of [
  ["declined for lack of funds", { status: 402, body: { error: "Payment was declined at settlement; no data was returned", code: "PAYMENT_DECLINED", reason: "insufficient_funds", paymentOutcome: "declined" } }, /needs USDC on Base mainnet/],
  ["declined for another reason", { status: 402, body: { error: "Payment was declined at settlement; no data was returned", code: "PAYMENT_DECLINED", reason: "invalid_transaction_state", paymentOutcome: "declined" } }, /Payment declined at settlement.*<code>invalid_transaction_state<\/code>\. Check your wallet/],
] as const) {
  test(`a signed payment ${name} is explained and never described as free`, async () => {
    const fixture = browser({ settlement });
    const result = await pay(API + ENDPOINT, fixture.show, { quote: quote() });
    assert.match(fixture.shown.at(-1)?.html ?? "", wording);
    assert.doesNotMatch(fixture.shown.at(-1)?.html ?? "", /nothing was charged/i);
    assert.deepEqual(result, { status: "failed", authorizationPossible: true });
  });
}

function assertUnknownPayment(fixture: ReturnType<typeof browser>, result: unknown) {
  const message = fixture.shown.at(-1)?.html ?? "";
  assert.equal(fixture.shown.at(-1)?.tone, "err");
  assert.match(message, /payment outcome unknown/i);
  assert.match(message, /may still settle.*do not pay again.*check your wallet and receipt/is);
  assert.doesNotMatch(message, /nothing was charged|no payment was submitted|did not complete|declined|retry|try again|needs USDC|failed to fetch|paid &amp; delivered/i);
  assert.deepEqual(result, { status: "failed", authorizationPossible: true });
  assert.equal(fixture.requests.filter(request => request.headers.has("payment-signature")).length, 1);
  return message;
}

for (const [name, options] of [
  ["a lost connection", { lostAfterSigning: true }],
  ["a proxy error", { settlement: { status: 502, body: null } }],
  ["an ambiguous server error", { settlement: { status: 500, body: { error: "Retry now", reason: "insufficient_funds" } } }],
  ["an unconfirmed settlement", { settlement: { status: 504, body: { error: "Retry now", paymentOutcome: "unknown", retryable: false, settlementTransaction: "<b>retry</b>" } } }],
  ["an unknown outcome with HTTP success", { settlement: { status: 200, body: { paymentOutcome: "unknown" } } }],
] as const) {
  test(`${name} after signing warns against a second payment`, async () => {
    const fixture = browser(options);
    const result = await pay(API + ENDPOINT, fixture.show, { quote: quote() });
    assertUnknownPayment(fixture, result);
  });
}

test("an unknown settlement shows the transaction hash for checking without claiming success", async () => {
  const hash = "0x" + "ab".repeat(32);
  const fixture = browser({ settlement: { status: 504, body: {
    error: "Check before retrying", paymentOutcome: "unknown", retryable: false, settlementTransaction: hash,
  } } });
  const result = await pay(API + ENDPOINT, fixture.show, { quote: quote() });
  assert.ok(assertUnknownPayment(fixture, result).includes(hash));
});

test("an unfinished browser fetch is aborted and reported as a timeout", async () => {
  const fixture = browser();
  let aborted = false;
  let directAborted = false;
  const requests: Request[] = [];
  const onDirectAbort = () => { directAborted = true; };
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    // A real transport retains its active HTTP request until completion.
    requests.push(request);
    init?.signal?.addEventListener("abort", onDirectAbort);
    return new Promise<Response>((_resolve, reject) => {
      request.signal.addEventListener("abort", () => { aborted = true; reject(request.signal.reason); });
    });
  };
  await pay(API + ENDPOINT, fixture.show, { quote: quote(), timeoutMs: 250 });
  assert.equal(fixture.shown.at(-1)?.tone, "err");
  assert.match(fixture.shown.at(-1)?.html ?? "", /timed out/i);
  assert.equal(requests.length, 1, "The request reached the external HTTP boundary");
  assert.equal(directAborted, true);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(aborted, true);
  assert.equal(fixture.signatures.length, 0);
});

test("missing wallet produces an install hint without a rejected promise", async () => {
  const fixture = browser();
  delete (globalThis as any).window.ethereum;
  await assert.doesNotReject(pay(API + ENDPOINT, fixture.show, { quote: quote() }));
  assert.equal(fixture.shown.at(-1)?.tone, "err");
  assert.match(fixture.shown.at(-1)?.html ?? "", /No browser wallet/i);
});

test("without a wallet the help offers this page's address to open in a wallet app", async (t) => {
  const fixture = browser();
  const href = `${API}/inspect.html?token=${RECIPIENT}&note="<b>"`;
  const click: (() => Promise<void>)[] = [];
  const button = { textContent: "Copy page address", addEventListener: (_event: string, run: () => Promise<void>) => click.push(run) };
  const copied: string[] = [];
  let clipboard: unknown = { writeText: async (text: string) => { copied.push(text); } };
  (globalThis as any).window = { location: { origin: API, href } };
  (globalThis as any).document = { getElementById: (id: string) => fixture.shown.at(-1)?.html.includes(`id="${id}"`) ? button : null };
  const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
  Object.defineProperty(globalThis, "navigator", { configurable: true, get: () => ({ clipboard }) });
  t.after(() => { delete (globalThis as any).document; Object.defineProperty(globalThis, "navigator", navigatorBefore); });

  await pay(API + ENDPOINT, fixture.show, { quote: quote() });
  const help = fixture.shown.at(-1)?.html ?? "";
  assert.ok(help.includes(`<code>${API}/inspect.html?token=${RECIPIENT}&amp;note=&quot;&lt;b&gt;&quot;</code>`));
  assert.match(help, /wallet app.s browser/);
  assert.match(help, /Nothing was charged/);
  await click[0]();
  assert.deepEqual(copied, [href]);
  assert.equal(button.textContent, "Address copied");
  clipboard = undefined;
  await click[0]();
  assert.match(button.textContent, /Select the address/);
});

test("a purchased inspection returns structured data and identifies both payment requests", async () => {
  const fixture = browser();
  const result = await pay(API + ENDPOINT, fixture.show, { quote: quote(), client: "agenttoll-inspect/1.0.0" });
  assert.equal(result?.status, "delivered");
  assert.deepEqual(result?.data, { symbol: "eth", usd: 2000 });
  assert.equal(result?.signed, true);
  assert.equal(result?.network, "base");
  assert.deepEqual(fixture.requests.map(r => r.headers.get("x-agenttoll-client")), ["agenttoll-inspect/1.0.0", "agenttoll-inspect/1.0.0"]);
});

test("an authorized payment failure tells the caller to prevent an immediate second charge", async () => {
  const fixture = browser({ status: 402, reason: "insufficient balance" });
  const result = await pay(API + ENDPOINT, fixture.show, { quote: quote() });
  assert.equal(result?.status, "failed");
  assert.equal(result?.authorizationPossible, true);
});

test("rejecting the wallet before signing leaves the inspection retryable", async () => {
  const fixture = browser({ accountError: "User rejected request" });
  const result = await pay(API + ENDPOINT, fixture.show, { quote: quote() });
  assert.equal(result?.status, "failed");
  assert.equal(result?.authorizationPossible, false);
});

test("timing out while the wallet signature is pending reports a possible authorization", async () => {
  const fixture = browser();
  const provider = (globalThis as any).window.ethereum;
  const request = provider.request.bind(provider);
  provider.request = (args: { method: string }) => args.method === "eth_signTypedData_v4" ? new Promise(() => {}) : request(args);
  const result = await pay(API + ENDPOINT, fixture.show, { quote: quote(), timeoutMs: 250 });
  assert.match(fixture.shown.at(-1)?.html ?? "", /payment outcome unknown.*do not pay again/is);
  assert.equal(result?.status, "failed");
  assert.equal(result?.authorizationPossible, true);
});
