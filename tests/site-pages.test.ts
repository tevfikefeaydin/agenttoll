import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

for (const [name, address] of [
  ['index', 'https://agenttoll.app/'],
  ['run', 'https://agenttoll.app/run'],
  ['inspect', 'https://agenttoll.app/inspect.html'],
  ['research', 'https://agenttoll.app/research.html'],
  ['base-scout', 'https://agenttoll.app/base-scout.html'],
  ['watch-radar', 'https://agenttoll.app/watch-radar.html'],
  // Its evidence stays after # in the reader's own link, so the page names no address.
  ['shared-report', undefined],
] as const) {
  test(`a link to ${name} previews with that page's own title, description, address and image`, () => {
    const page = read(`public/${name}.html`);
    const meta = (key: string) => [...page.matchAll(new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)">`, 'g'))].map(match => match[1]);
    const title = /<title>([^<]+)<\/title>/.exec(page)![1].replace(/ \| AgentToll$/, '');
    const [description] = meta('description');
    assert.ok(description);
    for (const [key, value] of Object.entries({
      'og:type': 'website', 'og:site_name': 'AgentToll', 'og:title': title, 'og:description': description,
      'og:image': 'https://agenttoll.app/og.png', 'og:image:width': '1200', 'og:image:height': '630',
      'twitter:card': 'summary_large_image', 'twitter:title': title, 'twitter:description': description,
      'twitter:image': 'https://agenttoll.app/og.png',
    })) assert.deepEqual(meta(key), [value], key);
    assert.deepEqual(meta('og:url'), address ? [address] : []);
    assert.equal(/<link rel="canonical" href="([^"]+)">/.exec(page)?.[1], address);
    // Crawlers may stop after the first few kilobytes, before the inlined styles end.
    assert.ok(page.indexOf('og:title') < page.indexOf('<style>'));
  });
}

test('every page that takes a payment says how to pay on a phone', () => {
  for (const name of ['index', 'inspect', 'research']) assert.match(read(`public/${name}.html`), /On a phone, open this page in your wallet app’s browser/);
});

test('the home page describes the replay as the redacted illustration it is', () => {
  const page = read('public/index.html');
  assert.match(page, /<a href="\/run">Watch an illustrative replay of two paid calls →<\/a>/);
  assert.doesNotMatch(page, /already paid for|transactions? linked/);
});

test('the preview image has the announced size', () => {
  const image = readFileSync(new URL('../public/og.png', import.meta.url));
  assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [1200, 630]);
});
