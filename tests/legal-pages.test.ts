import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

// Every outside host that the data services contact, and the name the privacy page gives it.
const receivesAddresses = {
  'api.gopluslabs.io': 'GoPlus', 'api.honeypot.is': 'Honeypot.is', 'sourcify.dev': 'Sourcify', 'base.blockscout.com': 'Blockscout',
  'api.dexscreener.com': 'DexScreener', 'api.geckoterminal.com': 'GeckoTerminal', 'coins.llama.fi': 'DefiLlama',
  'mainnet.base.org': 'mainnet.base.org', 'base-rpc.publicnode.com': 'PublicNode', 'base.meowrpc.com': 'MeowRPC', 'rpc.ankr.com': 'Ankr',
};
const receivesNoRequestedAddress = [
  'api.coingecko.com', 'api.binance.com', 'api.coinbase.com', 'api.alternative.me', 'open.er-api.com', 'api.btcturk.com', 'www.paribu.com',
  'api.github.com', 'github.com', 'raw.githubusercontent.com',
  // Payment statistics ask these about our own public receiving address only.
  'base.gateway.tenderly.co', 'base-sepolia.blockscout.com', 'sepolia.base.org',
];
test('the privacy page names every provider that can receive a requested token or wallet address', () => {
  const services = readdirSync(new URL('../src/services/', import.meta.url)).map(file => read('src/services/' + file)).join('\n');
  const hosts = new Set([...services.matchAll(/https:\/\/([a-z0-9.-]+)/g)].map(match => match[1]));
  const text = read('public/privacy.html').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
  const thirdParties = text.slice(text.indexOf('Third parties'), text.indexOf('Your choices'));
  for (const host of hosts) {
    const provider = receivesAddresses[host as keyof typeof receivesAddresses];
    if (provider) assert.ok(thirdParties.includes(provider), `${provider} is missing from the privacy page`);
    else assert.ok(receivesNoRequestedAddress.includes(host), `Say on the privacy page, or here, whether ${host} receives a token or wallet address`);
  }
  assert.match(thirdParties, /to Ankr when that optional activity source is enabled/);
});

for (const [name, address] of [['terms', 'https://agenttoll.app/terms'], ['privacy', 'https://agenttoll.app/privacy']]) {
  test(`the ${name} page has a main landmark, underlined links and its public address`, () => {
    const page = read(`public/${name}.html`);
    assert.match(page, /<main\b[^>]*>[\s\S]*<h1>[\s\S]*<\/main>\s*<\/body>/);
    assert.doesNotMatch(page, /text-decoration:\s*none/);
    assert.ok(page.includes(`<link rel="canonical" href="${address}">`));
  });
}
