import assert from 'node:assert/strict';
import test from 'node:test';

class Control {
  value = ''; textContent = ''; innerHTML = ''; hidden = true; disabled = false; tabIndex = 0;
  dataset: Record<string, string> = {}; parentElement: unknown = null;
  handlers = new Map<string, (event: object) => unknown>();
  addEventListener(name: string, handler: (event: object) => unknown) { this.handlers.set(name, handler); }
  setAttribute() {} removeAttribute() {} append() {} focus() {} scrollIntoView() {}
  async click() { await this.handlers.get('click')?.({}); }
}

test('research page explains a failed price check and shows pool IDs, small prices and unsigned stops as they are', async () => {
  const globals = globalThis as any;
  const previous = { document: globals.document, window: globals.window, location: globals.location, fetch: globals.fetch };
  const controls = new Map<string, Control>();
  const control = (id: string) => { if (!controls.has(id)) controls.set(id, new Control()); return controls.get(id)!; };
  const origin = 'https://agenttoll.app';
  const recipient = '0xe55359021a6a22d8385b827405991c56075f56f8';
  const pool = '0x' + 'd'.repeat(64), token = '0x' + 'a'.repeat(40);
  const at = '2026-09-26T10:00:00.000Z';
  const radar = { chain: 'base', at, source: 'geckoterminal-new-pools', count: 1, minLiquidityUsd: 10000,
    pools: [{ name: 'TEST / WETH', pool, token, createdAt: at, priceUsd: 0.0000087555, volume24hUsd: 0.004, liquidityUsd: 10000 }] };
  const wallet = { async request({ method }: { method: string }) {
    if (method === 'eth_requestAccounts') return ['0x' + '1'.repeat(40)];
    if (method === 'eth_chainId') return '0x2105';
    throw new Error('Unexpected wallet request ' + method);
  } };
  let answer: 'unavailable' | 'price' | 'data' = 'unavailable';
  globals.document = { getElementById: control, querySelectorAll: () => [], querySelector: control, createElement: () => new Control() };
  globals.location = { origin, hash: '', href: origin + '/research.html' };
  globals.window = { location: globals.location, ethereum: wallet, addEventListener() {} };
  globals.fetch = async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.includes('agent-card')) return Response.json({ url: origin, dataNetwork: 'base', identity: { payTo: recipient },
      interfaces: { http: { baseUrl: origin, payment: { protocol: 'x402', version: 2, asset: 'USDC', network: 'eip155:8453' } } } });
    if (answer === 'unavailable') return new Response(null, { status: 502 });
    if (answer === 'data') return Response.json(radar);
    return new Response(null, { status: 402, headers: { 'payment-required': btoa(JSON.stringify({ x402Version: 2, resource: { url: url.href }, accepts: [{
      scheme: 'exact', network: 'eip155:8453', amount: '3000', payTo: recipient, maxTimeoutSeconds: 60,
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', extra: { name: 'USD Coin', version: '2' } }] })) } });
  };
  const until = async (id: string, text: RegExp) => {
    for (let i = 0; i < 100 && !text.test(control(id).textContent); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.match(control(id).textContent, text);
  };
  try {
    await import('../web/research.js');
    await control('discovery-price').click();
    await until('research-status', /^The service is temporarily unavailable \(HTTP 502\)\. Try again in a few minutes\. No payment was requested\.$/);

    answer = 'price';
    await control('discovery-price').click();
    await until('research-status', /^Prices ready/);
    answer = 'data';
    await control('purchase-button').click();
    const results = control('discovery-results').innerHTML;
    assert.ok(results.includes(`Token: ${token}<`));
    assert.ok(results.includes(`Pool: ${pool}<`));
    assert.ok(results.includes('<dt>Reported price</dt><dd>$0.000008756</dd>'));
    assert.ok(results.includes('<dt>24h volume</dt><dd>Under $0.01</dd>'));

    delete globals.window.ethereum;
    answer = 'price';
    await control('discovery-price').click();
    await until('research-status', /^Prices ready/);
    await control('purchase-button').click();
    assert.match(control('payment-status').innerHTML, /<code>https:\/\/agenttoll\.app\/research\.html<\/code>/);
    assert.match(control('research-status').textContent, /was not signed, so nothing was charged for it/);
  } finally { Object.assign(globals, previous); }
});
