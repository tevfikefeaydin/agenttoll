import test from 'node:test';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ExactEvmScheme, toClientEvmSigner } from '@x402/evm';
import { wrapFetchWithPayment, x402Client, x402HTTPClient } from '@x402/fetch';
import { createPaymentClient } from '../src/payment-policy.js';

test('real middleware payment lifecycle remains bounded and sanitizes facilitator errors', async (t) => {
  process.env.DOTENV_CONFIG_PATH = 'agenttoll-audit-absent.env';
  process.env.ADDRESS = '0x1111111111111111111111111111111111111111';
  process.env.NETWORK = 'base-sepolia';
  process.env.FACILITATOR_URL = 'https://facilitator.audit.invalid';
  process.env.REQUEST_TIMEOUT_MS = '200';
  delete process.env.VERCEL;
  const account = privateKeyToAccount(generatePrivateKey());
  const nativeFetch = globalThis.fetch;
  let mode = 'initialization';
  let settleCalls = 0;
  let releaseSupported!: () => void;
  const supported = { kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:84532' }], extensions: [], signers: {} };
  const unlisted = '0x' + '22'.repeat(20);
  let duringLookup: (() => Promise<void>) | undefined;
  const logs = new Map<string, Record<string, unknown>>();
  t.mock.method(console, 'log', (line: string) => {
    if (!line.startsWith('{')) return;
    const entry = JSON.parse(line);
    if (entry.requestId) logs.set(entry.requestId, entry);
  });
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('http://127.0.0.1:')) return nativeFetch(input, init);
    if (url.endsWith('/supported')) {
      if (mode === 'initialization') return new Promise<Response>(resolve => { releaseSupported = () => resolve(Response.json(supported)); });
      return Response.json(supported);
    }
    if (url.endsWith('/verify')) {
      if (mode === 'declined-verify') return Response.json({ isValid: false, invalidReason: 'invalid_exact_evm_payload_signature' }, { status: 400 });
      if (mode === 'invalid-verify') return Response.json({ diagnostic: 'PRIVATE-UPSTREAM-DIAGNOSTIC' });
      if (mode === 'deadline') await new Promise(resolve => setTimeout(resolve, 125));
      return Response.json({ isValid: true, payer: account.address });
    }
    if (url.endsWith('/settle')) {
      settleCalls++;
      if (mode === 'declined-settle') return Response.json({ success: false, errorReason: 'insufficient_funds', transaction: '', network: 'eip155:84532', payer: account.address }, { status: 400 });
      if (mode === 'invalid-settle') return Response.json({ diagnostic: 'PRIVATE-UPSTREAM-DIAGNOSTIC' });
      if (mode === 'deadline') await new Promise(resolve => setTimeout(resolve, 125));
      return Response.json({ success: true, transaction: '0x' + 'ab'.repeat(32), network: 'eip155:84532', payer: account.address });
    }
    if (url === 'https://api.geckoterminal.com/api/v2/simple/networks/base/token_price/' + unlisted) {
      await duringLookup?.();
      return Response.json({ data: { attributes: { token_prices: {} } } });
    }
    if (url === 'https://api.dexscreener.com/latest/dex/tokens/' + unlisted) return Response.json({ pairs: [] });
    if (url.includes('base.org')) {
      const body = JSON.parse(String(init?.body));
      return Response.json({ jsonrpc: '2.0', id: body.id, result: body.method === 'eth_gasPrice' ? '0x3b9aca00' : '0x64' });
    }
    throw new Error('Unexpected external IO');
  });
  // Bind first so the server and the validating wallet use the same public URL.
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => { releaseSupported?.(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  process.env.PUBLIC_URL = baseUrl;
  const { default: app } = await import('../src/app.js');
  server.on('request', app);
  const payment = createPaymentClient('base-sepolia', toClientEvmSigner(account), { baseUrl, recipient: process.env.ADDRESS, timeoutMs: 3000 });

  await t.test('initialization cannot hold the request beyond its total deadline', async () => {
    // The facilitator mock deliberately ignores its own timeout signal.
    const res = await nativeFetch(baseUrl + '/api/gas', { signal: AbortSignal.timeout(1000) });
    // Initialization starts at module load, so its own deadline may have
    // expired before this request starts (502) or during the request (504).
    assert.ok([502, 504].includes(res.status));
    assert.ok(['UPSTREAM_UNAVAILABLE', 'REQUEST_TIMEOUT'].includes((await res.json()).code));
  });
  releaseSupported(); mode = 'healthy';
  await t.test('normal payment returns data, freshness metadata and a receipt', async () => {
    const res = await payment.fetchWithPayment('/api/gas');
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('payment-response'));
    const body = await res.json();
    assert.equal(body.latestBlock, 100);
    assert.equal(body.meta.requestId, res.headers.get('x-request-id'));
    assert.equal(body.meta.dataNetwork, 'base');
    assert.equal(body.meta.paymentNetwork, 'base-sepolia');
  });
  await t.test('stock x402 v2 fetch client completes the quote and signed retry', async () => {
    const client = new x402Client().register('eip155:84532', new ExactEvmScheme(toClientEvmSigner(account)));
    const fetchWithPayment = wrapFetchWithPayment(nativeFetch, client);
    const before = settleCalls;
    const response = await fetchWithPayment(baseUrl + '/api/gas');
    assert.equal(response.status, 200);
    assert.equal((await response.json()).latestBlock, 100);
    assert.ok(response.headers.get('payment-response'));
    assert.equal(settleCalls, before + 1);
  });
  await t.test('a client reading only the JSON quote body can create an accepted v2 payment', async () => {
    const client = new x402Client().register('eip155:84532', new ExactEvmScheme(toClientEvmSigner(account)));
    const httpClient = new x402HTTPClient(client);
    const before = settleCalls;
    const quote = await nativeFetch(baseUrl + '/api/gas');
    assert.equal(quote.status, 402);
    const required = await quote.json();
    assert.equal(required.x402Version, 2);
    assert.equal(required.accepts[0].network, 'eip155:84532');
    const payload = await client.createPaymentPayload(required);
    const response = await nativeFetch(baseUrl + '/api/gas', { headers: httpClient.encodePaymentSignatureHeader(payload) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).latestBlock, 100);
    assert.ok(response.headers.get('payment-response'));
    assert.equal(settleCalls, before + 1);
  });
  await t.test('invalid gas input fails preflight without settlement', async () => {
    const before = settleCalls;
    const res = await payment.fetchWithPayment('/api/gas?gasLimit=banana');
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, 'BAD_REQUEST');
    assert.equal(logs.get(body.requestId)?.facilitatorVerifyCalls, 0);
    assert.equal(settleCalls, before);
  });
  await t.test('a verified handler 400 stays isolated while another request settles', async () => {
    const before = settleCalls;
    const client = new x402Client().register('eip155:84532', new ExactEvmScheme(toClientEvmSigner(account)));
    const fetchWithPayment = wrapFetchWithPayment(nativeFetch, client);
    // Keep the verified token handler open until the gas request has completed.
    let gas: Response | undefined;
    duringLookup = async () => { gas = await payment.fetchWithPayment('/api/gas'); };
    const failed = await fetchWithPayment(baseUrl + '/api/base/token/' + unlisted)
      .finally(() => { duringLookup = undefined; });

    assert.equal(failed.status, 400);
    assert.equal(failed.headers.get('payment-response'), null);
    const body = await failed.json();
    assert.equal(body.code, 'BAD_REQUEST');
    assert.match(body.error, /No Base pool/);
    assert.equal(body.requestId, failed.headers.get('x-request-id'));
    const rejected = logs.get(body.requestId);
    assert.ok(rejected);
    assert.equal(rejected.paymentStage, 'submitted');
    assert.equal(rejected.paymentPhase, 'handler');
    assert.equal(rejected.paymentReason, 'handler_failed');
    assert.deepEqual(rejected.paymentDiagnostic, { version: 1, code: 'handler_failed' });
    assert.equal(rejected.facilitatorVerifyCalls, 1);
    assert.equal(rejected.verifiedPayer, account.address.toLowerCase());
    assert.equal(rejected.facilitatorSettleCalls, 0);
    assert.equal(rejected.settlementTransaction, null);

    assert.ok(gas);
    assert.equal(gas.status, 200);
    assert.ok(gas.headers.get('payment-response'));
    const gasId = (await gas.json()).meta.requestId;
    assert.equal(gasId, gas.headers.get('x-request-id'));
    assert.ok(gasId);
    assert.notEqual(gasId, body.requestId);
    const settled = logs.get(gasId);
    assert.ok(settled);
    assert.equal(settled.paymentStage, 'settled');
    assert.equal(settled.paymentReason, null);
    assert.equal(settled.paymentDiagnostic, undefined);
    assert.equal(settled.facilitatorVerifyCalls, 1);
    assert.equal(settled.facilitatorSettleCalls, 1);
    assert.equal(settled.settlementTransaction, '0x' + 'ab'.repeat(32));
    assert.equal(settleCalls, before + 1);
  });
  for (const stage of ['verify', 'settle']) await t.test(`malformed facilitator ${stage} output is sanitized and structured`, async () => {
    mode = `invalid-${stage}`;
    const res = await payment.fetchWithPayment('/api/gas');
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.code, 'UPSTREAM_UNAVAILABLE');
    assert.equal(body.requestId, res.headers.get('x-request-id'));
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE-UPSTREAM-DIAGNOSTIC/);
  });
  for (const stage of ['verify', 'settle']) await t.test(`recognized facilitator ${stage} decline remains a protocol 402`, async () => {
    mode = `declined-${stage}`;
    const res = await payment.fetchWithPayment('/api/gas');
    assert.equal(res.status, 402);
    const body = await res.json();
    assert.notEqual(body.code, 'UPSTREAM_UNAVAILABLE');
    assert.notEqual(body.retryable, true);
    if (stage === 'verify') {
      assert.equal(body.error, 'invalid_exact_evm_payload_signature');
      assert.deepEqual(body, JSON.parse(Buffer.from(res.headers.get('payment-required')!, 'base64').toString()));
    } else {
      assert.equal(res.headers.get('payment-required'), null);
      assert.equal(body.accepts, undefined);
    }
  });
  await t.test('verification plus settlement share one deadline and report ambiguity', async () => {
    mode = 'deadline';
    const res = await payment.fetchWithPayment('/api/gas');
    assert.equal(res.status, 504);
    const body = await res.json();
    assert.equal(body.code, 'REQUEST_TIMEOUT');
    assert.equal(body.retryable, false);
    assert.equal(body.paymentOutcome, 'unknown');
  });
});
