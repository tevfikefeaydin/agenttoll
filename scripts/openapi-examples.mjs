// Run with node --import tsx. Canonical descriptions, prices, parameters and examples.
import { readFileSync, writeFileSync } from "node:fs";
import { ENDPOINTS } from "../src/endpoints.ts";
const file = new URL("../public/openapi.json", import.meta.url);
const current = readFileSync(file, "utf8");
import { MCP_DISCOVERY } from "../src/mcp-discovery.ts";
const spec = JSON.parse(current);
spec.info["x-mcp"] = MCP_DISCOVERY;
spec.components ??= {};
spec.components.securitySchemes ??= {};
spec.components.securitySchemes.X402Payment = {
  type: "apiKey", in: "header", name: "PAYMENT-SIGNATURE",
  description: "Per-request x402 v2 authorization for the signed retry only. Send an unsigned GET first for a free HTTP 402 quote. Never provide a private key."
};
for (const endpoint of ENDPOINTS) {
  const operation = (spec.paths[endpoint.path] ??= {}).get ??= {};
  operation.summary = endpoint.description;
  operation.security = [{ X402Payment: [] }];
  operation.operationId = endpoint.tool;
  operation["x-payment-info"] ??= { price: { currency: "USD", mode: "fixed" } };
  operation["x-payment-info"].price.amount = endpoint.price.slice(1);
  operation.parameters = [];
  for (const [location, schema, examples] of [
    ["path", endpoint.discovery.pathParamsSchema, endpoint.discovery.pathParams],
    ["query", endpoint.discovery.inputSchema, endpoint.discovery.input],
  ]) for (const [name, property] of Object.entries(schema?.properties ?? {})) {
    operation.parameters.push({ name, in: location, required: location === "path" || Boolean(schema.required?.includes(name)), schema: property,
      ...(examples?.[name] === undefined ? {} : { example: examples[name] }) });
  }
  const responses = operation.responses ??= {};
  responses["200"] = { description: "Success. meta describes response freshness and configured networks.",
    content: { "application/json": { example: { ...endpoint.discovery.output, meta: { requestId: "example-request", servedAt: endpoint.discovery.output.at ?? "2026-08-19T12:00:00.000Z", observedAt: endpoint.discovery.output.at ?? null, ageSeconds: endpoint.discovery.output.at ? 0 : null, dataNetwork: "base", paymentNetwork: "base" } } } } };
  responses["402"] = { description: "Unsigned x402 v2 quote in the base64 JSON PAYMENT-REQUIRED header and the same complete quote in the JSON body. After a signed request, error in the quote says why the payment was refused. A payment declined at settlement carries no quote: its body is an ApiError with code PAYMENT_DECLINED and a reason.", headers: { "PAYMENT-REQUIRED": { schema: { type: "string" } } } };
  for (const [status, description] of [[400, "Invalid input"], [429, "Rate limited"], [502, "Upstream unavailable"], [503, "Endpoint paused or service overloaded"], [504, "Request deadline exceeded"]]) {
    responses[status] = { description, content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } } };
  }
}
spec.paths["/api/ready"] = { get: { summary: "Facilitator and Base RPC readiness (free, cached for 15 seconds)", security: [], responses: { "200": { description: "Both dependencies ready" }, "503": { description: "A required dependency is unavailable" } } } };
spec.components ??= {};
spec.components.schemas ??= {};
spec.components.schemas.ApiError = { type: "object", required: ["error", "code", "retryable", "retryAfter", "requestId"], properties: { error: { type: "string" }, code: { type: "string" }, retryable: { type: "boolean" }, retryAfter: { type: "integer", nullable: true }, requestId: { type: "string" },
  reason: { type: "string", description: "Why a payment was declined." },
  paymentOutcome: { type: "string", enum: ["declined", "unknown"], description: "Sent once settlement has started. unknown: the payment may still settle, so check the wallet before paying again." },
  settlementTransaction: { type: "string", description: "Transaction to check when the outcome is unknown and the transfer was broadcast." } } };
spec.info.description = "Base mainnet data with x402 payments. Hosted prices: $0.001-$0.008 USDC. Self-hosted payment network and recipient are configured at startup; inspect /api/catalog and /.well-known/agent-card.json. PAYMENT-SIGNATURE sends authorization; PAYMENT-REQUIRED and PAYMENT-RESPONSE carry the quote and receipt.";
const result = JSON.stringify(spec, null, 2) + "\n";
if (process.argv.includes("--check")) {
  if (current.replace(/\r\n/g, "\n") !== result) { console.error("OpenAPI is stale; run npm run generate"); process.exitCode = 1; }
  else console.log(`OpenAPI agrees with ${ENDPOINTS.length} registered endpoints.`);
} else { writeFileSync(file, result); console.log(`Generated ${ENDPOINTS.length} OpenAPI operations.`); }
