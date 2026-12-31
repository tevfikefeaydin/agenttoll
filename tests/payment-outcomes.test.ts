import test from 'node:test';
import assert from 'node:assert/strict';
import { get, type IncomingMessage } from 'node:http';
import { json } from 'node:stream/consumers';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ExactEvmScheme, toClientEvmSigner } from '@x402/evm';
import { wrapFetchWithPayment, x402Client, x402HTTPClient } from '@x402/fetch';

const SAFELISTED = new Set(['accept', 'accept-language', 'content-language', 'range']);

test('a payer is never charged without an answer or told a wrong outcome', async (t) => {
  Object.assign(process.env, { DOTENV_CONFIG_PATH: 'agenttoll-audit-absent.env', ADDRESS: '0x' + '11'.repeat(20),
    NETWORK: 'base-sepolia', FACILITATOR_URL: 'https://facilitator.audit.invalid', REQUEST_TIMEOUT_MS: '1000' });
  delete process.env.VERCEL;
  const account = privateKeyToAccount(generatePrivateKey());
  const nativeFetch = globalThis.fetch;
  const transaction = '0x' + 'ab'.repeat(32);
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const lines: string[] = [];
  const refused = (errorReason: string, hash = '', status = 400) =>
    Response.json({ success: false, errorReason, transaction: hash, network: 'eip155:84532' }, { status });
  const settled = () => Response.json({ success: true, transaction, network: 'eip155:84532', payer: account.address });
  let settleCalls = 0, providerDelay = 0;
  /** What the facilitator answers to each settle call; the last entry repeats. */
  let settlements: (() => Response)[] = [settled];
  for (const level of ['log', 'warn', 'error'] as const) t.mock.method(console, level, (...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('http://127.0.0.1:')) return nativeFetch(input, init);
    if (url.endsWith('/supported')) return Response.json({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:84532' }], extensions: [], signers: {} });
    if (url.endsWith('/verify')) return Response.json({ isValid: true, payer: account.address });
    if (url.endsWith('/settle')) {
      return settlements[Math.min(settleCalls++, settlements.length - 1)]();
    }
    if (url.includes('geckoterminal')) {
      await wait(providerDelay);
      return Response.json({ data: { attributes: { token_prices: { [url.split('/').pop()!]: '1.5' } } } });
    }
    if (url.includes('base.org')) return Response.json({ jsonrpc: '2.0', id: JSON.parse(String(init?.body)).id, result: '0x64' });
    throw new Error('Unexpected external IO');
  });
  const { default: app } = await import('../src/app.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const client = new x402Client().register('eip155:84532', new ExactEvmScheme(toClientEvmSigner(account)));
  const http = new x402HTTPClient(client);
  const sign = async (path: string) => {
    settleCalls = 0;
    const quote = await (await nativeFetch(base + path)).json();
    return http.encodePaymentSignatureHeader(await client.createPaymentPayload(quote));
  };
  const pay = async (path: string, answers = [settled], init: RequestInit = {}) => {
    settlements = answers;
    const response = await nativeFetch(base + path, { ...init, headers: await sign(path) });
    settlements = [settled];
    return response;
  };
  /** The log line of the latest signed request; written once the response has been sent. */
  const logged = async () => {
    await wait(20);
    return lines.filter(line => line.startsWith('{')).map(line => JSON.parse(line)).filter(row => row.paymentSubmitted).at(-1);
  };
  const token = (n: number) => '/api/base/token/0x' + String(n).padStart(40, '0');

  await t.test('settlement does not start when the answer could no longer be returned', async () => {
    providerDelay = 900;
    const response = await pay(token(1));
    providerDelay = 0;
    const body = await response.json();
    assert.equal(response.status, 504);
    assert.equal(settleCalls, 0, 'the payer must not be charged for an answer that cannot arrive');
    assert.equal(body.retryable, true);
    assert.equal(body.paymentOutcome, undefined);
    const row = await logged();
    assert.deepEqual([row.paymentStage, row.paymentPhase, row.paymentReason, row.facilitatorSettleCalls, row.paymentDiagnostic.code],
      ['submitted', 'settle', 'request_timeout', 0, 'request_deadline']);
  });
  await t.test('an unconfirmed settlement carries no contradicting receipt', async () => {
    const response = await pay('/api/gas', [() => Response.json({ odd: true })]);
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('payment-response'), null);
    assert.notEqual((await http.processResponse(response.clone())).paymentStatus, 'settle_failed');
    assert.equal((await response.json()).paymentOutcome, 'unknown');
  });
  await t.test('only a valid transaction matching the quoted terms confirms settlement', async () => {
    const receipt = { success: true, transaction, network: 'eip155:84532', amount: '1000' };
    const valid = await pay('/api/gas', [() => Response.json(receipt)]);
    assert.equal(valid.status, 200);
    assert.ok(valid.headers.has('payment-response'));
    assert.equal((await logged()).settlementAmount, receipt.amount);

    for (const patch of [
      { transaction: '' }, { transaction: 'invalid-hash' }, { network: 'eip155:8453' },
      { amount: '999' }, { amount: '1001' }, { amount: '01000' }, { errorReason: 'insufficient_funds' },
    ]) {
      const response = await pay('/api/gas', [() => Response.json({ ...receipt, ...patch })]);
      const body = await response.json();
      assert.equal(response.status, 502, JSON.stringify(patch));
      assert.equal(settleCalls, 1);
      assert.equal(response.headers.get('payment-response'), null);
      assert.equal(response.headers.get('retry-after'), null);
      assert.deepEqual([body.code, body.paymentOutcome, body.retryable, body.retryAfter],
        ['UPSTREAM_UNAVAILABLE', 'unknown', false, null]);
      assert.equal(body.latestBlock, undefined);
      assert.equal(body.settlementTransaction, patch.transaction === undefined ? transaction : undefined);
      const row = await logged();
      assert.deepEqual([row.paymentStage, row.paymentReason, row.paymentDiagnostic.code],
        ['unknown', 'facilitator_unavailable', 'facilitator_invalid_response']);
      assert.equal(row.paymentDiagnostic.providerResponseKind, 'inconsistent_receipt');
      assert.equal(row.paymentDiagnostic.providerHttpStatus, undefined);
      assert.equal(row.settlementTransaction, body.settlementTransaction ?? null);
      assert.deepEqual([row.settlementAmount, row.settlementAsset, row.settlementNetwork], [undefined, undefined, undefined]);
    }
  });
  await t.test('a malformed confirmation cannot erase a pending transaction', async () => {
    const response = await pay('/api/gas', [() => refused('settlement_pending', transaction),
      () => Response.json({ success: true, transaction: '', network: 'eip155:84532' })]);
    const body = await response.json();
    assert.equal(settleCalls, 2);
    assert.deepEqual([response.status, body.paymentOutcome, body.settlementTransaction], [502, 'unknown', transaction]);
    assert.equal(response.headers.get('payment-response'), null);
  });
  await t.test('a 400 missing success cannot turn a pending transfer into a refusal', async () => {
    const marker = 'PRIVATE-CONFIRMATION-MESSAGE';
    const response = await pay('/api/gas', [
      () => refused('settlement_pending', transaction),
      () => Response.json({ errorReason: 'insufficient_funds', message: marker }, { status: 400 }),
    ]);
    const body = await response.json();
    assert.equal(settleCalls, 2);
    assert.deepEqual([response.status, body.paymentOutcome, body.retryable, body.settlementTransaction],
      [502, 'unknown', false, transaction]);
    assert.equal(response.headers.get('payment-response'), null);
    assert.equal(response.headers.get('retry-after'), null);
    assert.equal(body.latestBlock, undefined);
    const row = await logged();
    assert.deepEqual([row.paymentStage, row.paymentPhase, row.settlementTransaction], ['unknown', 'settle', transaction]);
    assert.doesNotMatch(JSON.stringify([body, [...response.headers], lines]), new RegExp(marker));
    assert.deepEqual(row.paymentDiagnostic, { version: 1, code: 'facilitator_http_error',
      providerHttpStatus: 400, providerResponseKind: 'json_object' });
  });
  await t.test('a broadcast but unconfirmed transfer is reconciled once, then reported as unknown', async () => {
    const pending = () => refused('settlement_pending', transaction);
    const recovered = await pay('/api/gas', [pending, settled]);
    assert.equal(recovered.status, 200);
    assert.equal(settleCalls, 2);
    // What the facilitator says about the second try does not take the first transfer back.
    const outcomes: [string, (() => Response)[], number][] = [
      ['still pending', [pending], 2],
      ['nonce already used', [pending, () => refused('invalid_exact_evm_nonce_already_used')], 2],
      ['refused without an error status', [() => refused('settlement_pending', transaction, 200), () => refused('invalid_payload', '', 200)], 2],
      ['confirmation timed out', [() => refused('settle_exact_evm_transaction_confirmation_timed_out', transaction), () => refused('invalid_payload')], 2],
      ['node failure', [() => refused('settle_exact_node_failure', transaction, 200)], 1],
    ];
    for (const [name, answers, calls] of outcomes) {
      const response = await pay('/api/gas', answers);
      const body = await response.json();
      assert.deepEqual([response.status, body.paymentOutcome, body.retryable, body.settlementTransaction], [504, 'unknown', false, transaction], name);
      assert.equal(response.headers.get('payment-response'), null, name);
      assert.equal(settleCalls, calls, name);
      const row = await logged();
      assert.deepEqual([row.paymentStage, row.paymentReason, row.settlementTransaction], ['unknown', 'settlement_pending', transaction], name);
    }
  });
  await t.test('only the confirmed request delivers data when the facilitator refuses duplicate charges', async () => {
    // Model single-use enforcement by the facilitator, not the blockchain itself.
    const headers = await sign('/api/gas');
    const submit = () => nativeFetch(base + '/api/gas', { headers });
    settlements = [settled, () => refused('invalid_exact_evm_nonce_already_used')];
    try {
      const pair = await Promise.all([submit(), submit()]);
      const later = await submit();
      assert.deepEqual(pair.map(r => r.status).sort(), [200, 402]);
      assert.equal(later.status, 402);
      for (const response of [...pair, later]) {
        const body = await response.json();
        if (response.status === 200) {
          assert.equal(body.latestBlock, 100);
          assert.ok(response.headers.has('payment-response'));
        } else {
          assert.equal(body.latestBlock, undefined);
          assert.equal(body.paymentOutcome, 'declined');
          assert.equal(body.retryable, false);
          const receipt = response.headers.get('payment-response');
          assert.ok(receipt);
          assert.equal(JSON.parse(Buffer.from(receipt, 'base64').toString()).success, false);
        }
      }
    } finally {
      settlements = [settled];
    }
  });
  await t.test('a declined settlement explains itself in the body', async () => {
    const response = await pay('/api/gas', [() => refused('insufficient_funds')]);
    const body = await response.json();
    assert.equal(response.status, 402);
    assert.equal(body.code, 'PAYMENT_DECLINED');
    assert.equal(body.reason, 'insufficient_funds');
    assert.deepEqual((await logged()).paymentDiagnostic, { version: 1, code: 'facilitator_declined',
      providerCode: 'insufficient_funds', providerHttpStatus: 400 });
    assert.equal(body.requestId, response.headers.get('x-request-id'));
  });
  await t.test('requests that cannot carry a body are not settled', async () => {
    const head = await pay('/api/gas', undefined, { method: 'HEAD' });
    assert.equal(head.status, 400);
    assert.equal(settleCalls, 0);
    // fetch adds "Cache-Control: no-cache" to a conditional request, which would hide an empty 304.
    const headers = { ...await sign('/api/gas'), 'If-None-Match': '*' };
    const conditional = await new Promise<IncomingMessage>((resolve, reject) => { get(base + '/api/gas', { headers }, resolve).on('error', reject); });
    assert.equal(conditional.statusCode, 200);
    assert.equal((await json(conditional) as { latestBlock: number }).latestBlock, 100);
  });
  await t.test('preflight allows every header the official browser client sends', async () => {
    const sent: string[][] = [];
    const paid = await wrapFetchWithPayment(async (input, init) => {
      sent.push([...new Request(input, init).headers.keys()]);
      return nativeFetch(input, init);
    }, client)(base + '/api/gas');
    assert.equal(paid.status, 200);
    const preflight = await nativeFetch(base + '/api/gas', { method: 'OPTIONS', headers: { Origin: 'https://client.example', 'Access-Control-Request-Method': 'GET' } });
    const allowed = new Set((preflight.headers.get('access-control-allow-headers') ?? '').toLowerCase().split(/\s*,\s*/));
    for (const name of sent.flat()) assert.ok(SAFELISTED.has(name) || allowed.has(name), `${name} is blocked by CORS`);
  });
});
