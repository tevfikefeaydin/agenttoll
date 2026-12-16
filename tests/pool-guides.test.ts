import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ENDPOINT_MANIFEST } from "../src/endpoint-manifest.js";

const read = (name: string) => readFileSync(new URL("../public/" + name, import.meta.url), "utf8");

for (const [slug, path] of [["base-scout", "/api/base/scout"], ["watch-radar", "/api/watch/radar"]]) {
  test(slug + " guide matches the catalog and has crawlable links", () => {
    const entry = ENDPOINT_MANIFEST.find(item => item.path === path);
    assert.ok(entry);
    const file = slug + ".html";
    const url = "https://agenttoll.app/" + file;
    const page = read(file);
    assert.ok(page.includes('rel="canonical" href="' + url + '"'));
    assert.ok(page.includes(entry.price.slice(1) + " USDC PER CALL"));
    assert.ok(page.includes("<code>" + entry.tool + "</code>"));
    assert.ok(page.includes('curl -i "https://agenttoll.app' + path));
    assert.doesNotMatch(page, /<script|<form|@@[A-Z_]+@@/i);
    for (const source of ["index.html", "research.html"]) {
      assert.ok(read(source).includes('href="/' + file + '"'));
    }
    assert.ok(read("sitemap.xml").includes("<loc>" + url + "</loc>"));
    assert.ok(read("llms.txt").includes(url));
    assert.equal(JSON.parse(read("openapi.json")).paths[path].get.externalDocs.url, url);
  });
}
