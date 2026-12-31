import test from 'node:test';
import assert from 'node:assert/strict';

test('a submitted settlement may use the whole remaining request deadline', async (t) => {
  Object.assign(process.env, { DOTENV_CONFIG_PATH: 'agenttoll-audit-absent.env', ADDRESS: '0x' + '11'.repeat(20),
    NETWORK: 'base-sepolia', FACILITATOR_URL: 'https://facilitator.audit.invalid', REQUEST_TIMEOUT_MS: '25000' });
  delete process.env.VERCEL;
  const nativeFetch = globalThis.fetch;
  const payer = '0x' + '22'.repeat(20);
  const limits = new Map<AbortSignal, number>();
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => { const signal = nativeTimeout(ms); limits.set(signal, ms); return signal; });
  for (const level of ['log', 'warn', 'error'] as const) t.mock.method(console, level, () => {});
  let verifyLimit = 0, settleLimit = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/supported')) return Response.json({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:84532' }], extensions: [], signers: {} });
    if (url.endsWith('/verify')) { verifyLimit = limits.get(init!.signal!)!; return Response.json({ isValid: true, payer }); }
    if (url.endsWith('/settle')) { settleLimit = limits.get(init!.signal!)!; return Response.json({ success: true, transaction: '0x' + 'ab'.repeat(32), network: 'eip155:84532', payer }); }
    return Response.json({ jsonrpc: '2.0', id: JSON.parse(String(init?.body)).id, result: '0x64' });
  });
  const { default: app } = await import('../src/app.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/gas`;
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const quote = await (await nativeFetch(url)).json();
  const signature = Buffer.from(JSON.stringify({ x402Version: 2, accepted: quote.accepts[0], payload: { signature: '0x00', authorization: { from: payer, value: quote.accepts[0].amount } } })).toString('base64');
  const response = await nativeFetch(url, { headers: { 'payment-signature': signature } });
  assert.equal(response.status, 200);
  assert.equal(verifyLimit, 8000);
  assert.ok(settleLimit >= 25000, `settlement was limited to ${settleLimit} ms`);
});
