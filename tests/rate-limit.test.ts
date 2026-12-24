import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

test('the rate limiter meters IPv6 networks and never locks out new customers', async (t) => {
  Object.assign(process.env, { DOTENV_CONFIG_PATH: 'agenttoll-audit-absent.env', ADDRESS: '0x' + '11'.repeat(20),
    NETWORK: 'base-sepolia', FACILITATOR_URL: 'https://facilitator.audit.invalid', TRUST_PROXY: '1' });
  delete process.env.VERCEL;
  for (const level of ['log', 'warn', 'error'] as const) t.mock.method(console, level, () => {});
  t.mock.method(globalThis, 'fetch', async () => Response.json({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:84532' }], extensions: [], signers: {} }));
  const { default: app } = await import('../src/app.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const { port } = server.address() as { port: number };
  const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
  t.after(async () => { agent.destroy(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const status = (path: string, ip: string) => new Promise<number>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, agent, headers: { 'X-Forwarded-For': ip } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode!)); }).on('error', reject);
  });
  await t.test('addresses of one /64 share a bucket, neighbouring networks do not', async () => {
    const codes = [];
    for (let i = 1; i <= 61; i++) codes.push(await status('/api/health', `2001:db8:1:2::${i.toString(16)}`));
    assert.equal(codes.filter(code => code === 200).length, 60);
    assert.equal(codes.at(-1), 429);
    assert.equal(await status('/api/health', '2001:db8:1:3::1'), 200);
    assert.equal(await status('/api/health', '::ffff:198.51.100.1'), 200);
  });
  await t.test('a full table still quotes a new customer', async () => {
    let sent = 0;
    await Promise.all(Array.from({ length: 32 }, async () => { while (sent < 5000) { const n = sent++; await status('/api/none', `10.${n >> 16}.${(n >> 8) & 255}.${n & 255}`); } }));
    assert.equal(await status('/api/gas', '203.0.113.50'), 402);
  });
});
