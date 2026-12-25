// Assert identity, prices and parameter mappings, not only endpoint counts.
import { readFileSync, readdirSync } from "node:fs";
import { validateSnapshot } from "./publish-snapshot.mjs";
const scoutDir = new URL("../data/scout/", import.meta.url);
for (const file of readdirSync(scoutDir)) {
  if (file !== "index.json" && file.endsWith(".json")) validateSnapshot("scout", readFileSync(new URL(file, scoutDir)));
}
validateSnapshot("stats", readFileSync(new URL("../data/stats.json", import.meta.url)));
import { ENDPOINTS } from "../src/endpoints.ts";
import { DISCOVERY } from "../src/discovery.ts";
const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const problems = [];
const spec = JSON.parse(read("public/openapi.json"));
const server = read("mcp/server.ts");
const tools = [...server.matchAll(/paidTool\(\s*"([^"]+)"([\s\S]*?)(?=\n\s*paidTool\(|\n\s*return server)/g)];
const normalize = value => value.replace(/\$\{encodeURIComponent\([^)]*\)\}/g, "{}").replace(/\{[^}]*\}/g, "{}");
if (tools.length !== ENDPOINTS.length) problems.push(`MCP paid tools: ${tools.length}, registry: ${ENDPOINTS.length}`);
if (new Set(ENDPOINTS.map(e => e.path)).size !== ENDPOINTS.length || new Set(ENDPOINTS.map(e => e.tool)).size !== ENDPOINTS.length) problems.push("Duplicate endpoint or tool identity");
if (Object.keys(DISCOVERY).length !== ENDPOINTS.length) problems.push("Discovery has an unregistered or missing endpoint");
for (const endpoint of ENDPOINTS) {
  const op = spec.paths[endpoint.path]?.get;
  if (!op || op.operationId !== endpoint.tool || op["x-payment-info"]?.price?.amount !== endpoint.price.slice(1)) problems.push(`OpenAPI identity/price mismatch: ${endpoint.path}`);
  if (!op?.responses?.["200"]?.content?.["application/json"]?.example) problems.push(`Missing example: ${endpoint.path}`);
  if (!op?.responses?.["402"] || !op.security?.some(item => Array.isArray(item.X402Payment)) ||
      !op["x-payment-info"]?.protocols?.some(protocol => protocol.x402?.version === 2)) {
    problems.push("Missing x402 discovery metadata: " + endpoint.path);
  }
  const tool = tools.find(match => match[1] === endpoint.tool);
  const call = tool?.[2].match(/call\(\s*(?:"([^"]+)"|`([^`]+)`)/);
  if (!call || normalize(call[1] ?? call[2]) !== normalize(endpoint.path)) problems.push(`MCP tool path mismatch: ${endpoint.tool}`);
}
const scheme = spec.components?.securitySchemes?.X402Payment;
if (scheme?.type !== "apiKey" || scheme.in !== "header" || scheme.name !== "PAYMENT-SIGNATURE") problems.push("Invalid x402 signature header");
const paidPaths = Object.entries(spec.paths).filter(([, operation]) => operation.get?.["x-payment-info"]);
if (paidPaths.length !== ENDPOINTS.length) problems.push("OpenAPI has an unregistered paid path");
for (const name of ["get_payment_quote", "get_payment_budget"]) if (!new RegExp(`server\\.tool\\(\\s*"${name}"`).test(server)) problems.push(`Missing free MCP tool ${name}`);
const pkg = JSON.parse(read("mcp/package.json"));
const registry = JSON.parse(read("mcp/server.json"));
if (pkg.name !== "@tevfikefenew/agenttoll-mcp" || !registry.packages.some(p => p.registryType === "npm" && p.identifier === pkg.name)) problems.push("Unexpected npm package identity");
if (registry.version !== pkg.version || registry.packages.some(p => p.version !== pkg.version)) problems.push("MCP registry version differs from package metadata");
for (const file of ["README.md", "public/llms.txt", "public/index.html", "mcp/README.md", "public/base-scout.html", "public/watch-radar.html", "public/agenttoll-base-pools.md", "plugins/agenttoll/README.md"]) {
  if (!read(file).includes(`${pkg.name}@${pkg.version}`)) problems.push(`${file}: install example must pin the tested MCP version ${pkg.version}`);
}
const prices = ENDPOINTS.map(e => Number(e.price.slice(1)));
for (const file of ["public/llms.txt", "README.md", "mcp/README.md", "public/index.html", "public/run.html", "public/openapi.json", "mcp/server.json"]) {
  const text = read(file);
  for (const match of text.matchAll(/\$0\.\d+\s*[\u2013-]\s*\$0\.\d+/g)) {
    const [lo, hi] = match[0].split(/\s*[\u2013-]\s*/).map(value => Number(value.replace("$", "")));
    if (lo !== Math.min(...prices) || hi !== Math.max(...prices)) problems.push(`${file}: stale price range ${match[0]}`);
  }
  for (const match of text.matchAll(/(\d+)\s+(?:paid tools|endpoints)/gi)) if (Number(match[1]) !== ENDPOINTS.length) problems.push(`${file}: stale endpoint count ${match[0]}`);
}
if (problems.length) { for (const problem of problems) console.error(problem); process.exitCode = 1; }
else console.log(`${ENDPOINTS.length} endpoint identities, fees, MCP paths, OpenAPI operations and package version agree.`);
