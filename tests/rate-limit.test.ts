import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { Request, Response } from 'express';
import { createRateLimiter } from '../src/rate-limit.js';

test('trusted proxy addresses reach the network rate limiter', async (t) => {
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
});

const free = '/api/health';
const paid = '/api/gas';

function fixture() {
  let now = 0;
  const middleware = createRateLimiter(new Set([free]), path => path, () => now);
  function hit(path: string, ip: string) {
    let passed = false;
    let status: number | undefined;
    let header: string | undefined;
    let body: { retryAfter: number; code: string; retryable: boolean; requestId: string } | undefined;
    const res = {
      setHeader(name: string, value: string) {
        assert.equal(name, 'Retry-After');
        header = value;
      },
      getHeader(name: string) {
        assert.equal(name, 'X-Request-Id');
        return 'test-id';
      },
      status(value: number) { status = value; return this; },
      json(value: typeof body) { body = value; },
    };
    middleware({ path, ip } as Request, res as unknown as Response, () => { passed = true; });
    if (passed) {
      assert.equal(status, undefined);
      return 0;
    }
    assert.equal(status, 429);
    assert.ok(body);
    assert.equal(body.code, 'RATE_LIMITED');
    assert.equal(body.retryable, true);
    assert.equal(body.requestId, 'test-id');
    assert.equal(header, String(body.retryAfter));
    return body.retryAfter;
  }
  return { hit, at(ms: number) { now = ms; } };
}

test('IPv6 /64 and mapped IPv4 clients share their respective limits', () => {
  const { hit } = fixture();
  for (let i = 1; i <= 60; i++) {
    assert.equal(hit(free, `2001:db8:1:2::${i.toString(16)}`), 0);
    assert.equal(hit(free, '::ffff:198.51.100.1'), 0);
  }
  assert.equal(hit(free, '2001:db8:1:2::ff'), 60);
  assert.equal(hit(free, '2001:db8:1:3::1'), 0);
  assert.equal(hit(free, '198.51.100.1'), 60);
});

for (const [path, other, limit] of [[free, paid, 60], [paid, free, 600]] as const) {
  test(`${path} preserves active quotas at capacity and expires fixed windows in order`, () => {
    const { hit, at } = fixture();
    const first = '192.0.2.1';
    const second = '192.0.2.2';
    const newcomer = '192.0.2.3';
    for (let i = 0; i < limit; i++) assert.equal(hit(path, first), 0);
    at(10_000);
    assert.equal(hit(path, second), 0);
    for (let i = 0; i < 2498; i++) {
      assert.equal(hit(path, `10.0.${i >> 8}.${i & 255}`), 0);
    }
    at(10_999);
    assert.equal(hit(path, newcomer), 50);
    assert.equal(hit(other, newcomer), 0);
    assert.equal(hit(other, first), 0);
    assert.equal(hit(path, first), 50);
    for (let i = 1; i < limit; i++) assert.equal(hit(path, second), 0);
    assert.equal(hit(path, second), 60);
    at(59_999);
    assert.equal(hit(path, newcomer), 1);
    at(60_000);
    assert.equal(hit(path, newcomer), 0);
    assert.equal(hit(path, first), 10);
    assert.equal(hit(path, second), 10);
    at(70_000);
    assert.equal(hit(path, second), 0);
    assert.equal(hit(path, first), 0);
    for (let i = 1; i < limit; i++) assert.equal(hit(path, newcomer), 0);
    assert.equal(hit(path, newcomer), 50);
  });
}
