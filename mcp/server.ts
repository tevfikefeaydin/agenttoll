#!/usr/bin/env node
/**
 * AgentToll MCP server — exposes the pay-per-call API as MCP tools.
 *
 * Any MCP-compatible agent (Claude Desktop, Claude Code, etc.) can add this
 * server and start calling paid endpoints; each call is paid automatically
 * in USDC over x402. The agent wallet needs USDC on the configured network.
 *
 * Env:
 *   AGENT_PRIVATE_KEY  wallet that pays per call (optional for quote-only use)
 *   AGENTTOLL_NETWORK  base (default) or base-sepolia
 *   AGENTTOLL_URL      API base URL (default: https://agenttoll.app)
 *   AGENTTOLL_RECIPIENT expected recipient (required for a custom API host)
 *   AGENTTOLL_BUDGET_USDC session budget (default: 1)
 *   AGENTTOLL_MAX_PER_CALL_USDC optional lower per-call ceiling
 *   AGENTTOLL_TIMEOUT_MS total call deadline (default: 30000)
 *
 * Claude Desktop config example:
 *   "agenttoll": {
 *     "command": "npx",
 *     "args": ["-y", "tsx", "/path/to/agenttoll/mcp/server.ts"],
 *     "env": { "AGENT_PRIVATE_KEY": "0x..." }
 *   }
 */
import { McpServer, type ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { toClientEvmSigner } from "@x402/evm";
import { createPaymentClient, type PaymentClientOptions } from "./payment-policy.js";
import { MCP_VERSION } from "./version.js";
import { ENDPOINT_MANIFEST } from "./endpoint-manifest.js";

const INSTRUCTIONS = "Data about Base tokens, pools and wallets, plus a few market-wide prices. get_payment_quote and get_payment_budget are free. Every other tool spends the user's USDC on each call and needs a configured wallet. If a paid call fails after its payment was signed, that payment may have settled: check the wallet before repeating the call.";
const QUOTE_PATHS = ENDPOINT_MANIFEST.map(({ tool, path }) => `${tool} ${path}`).join(", ");

function failure(status: number, body: string): string {
  if (status === 402) {
    // Only a signed request ends in a 402 here, and the payment client gives each of those an error text.
    const answer = JSON.parse(body) as { reason?: string; error: string; paymentOutcome?: string };
    const reason = answer.reason ?? answer.error;
    // A refused payment repeats the whole quote. The agent only needs to know why.
    if (answer.paymentOutcome !== "unknown") {
      return `AgentToll returned 402: the payment was refused (${reason}).${reason === "insufficient_funds" ? " The paying wallet needs USDC on the configured network. It needs no ETH." : ""}`;
    }
  }
  return `AgentToll returned ${status}: ${body}`;
}

export function createAgentTollServer(options: PaymentClientOptions & { privateKey?: string; network?: string } = {}) {
  const account = options.privateKey ? privateKeyToAccount(options.privateKey as `0x${string}`) : undefined;
  const payment = createPaymentClient(options.network ?? "base", account ? toClientEvmSigner(account) : undefined, options);
  const clientHeaders = { "X-AgentToll-Client": `agenttoll-mcp/${MCP_VERSION}` };
  const addressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

  type PaidCall = (path: string, query?: Record<string, string | number | undefined>) => Promise<string>;
  async function callEndpoint(signal: AbortSignal, path: string, query: Record<string, string | number | undefined> = {}) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) params.set(key, String(value));
    }
    const qs = params.toString();
    const res = await payment.fetchWithPayment(`${path}${qs ? `?${qs}` : ""}`, { method: "GET", signal, headers: clientHeaders });
    const body = await res.text();
    if (!res.ok) throw new Error(failure(res.status, body));
    return body;
  }

  const server = new McpServer({ name: "agenttoll", version: MCP_VERSION }, { instructions: INSTRUCTIONS });
  function paidTool<Shape extends z.ZodRawShape>(
    name: typeof ENDPOINT_MANIFEST[number]["tool"], description: string, schema: Shape,
    callback: (args: z.output<z.ZodObject<Shape>>, call: PaidCall) => ReturnType<ToolCallback<z.ZodObject<Shape>>>,
  ) {
    const endpoint = ENDPOINT_MANIFEST.find(entry => entry.tool === name)!;
    // Every callback receives a call function bound to this MCP request's cancellation signal.
    return server.registerTool<z.ZodRawShape, z.ZodObject<Shape>>(name, {
      description: `${description} Costs ${endpoint.price} in USDC via x402.`,
      // A misspelled argument must not become a paid call with default values.
      inputSchema: z.strictObject(schema),
    }, (args, extra) => callback(args, (path, query) => callEndpoint(extra.signal, path, query)));
  }

  server.tool(
    "get_payment_budget",
    "Free: inspect the session USDC limit, spent/reserved/remaining amounts, expected network and recipient. Ambiguous signed failures remain reserved. This tool never requests a payment.",
    {},
    { readOnlyHint: true, openWorldHint: false },
    async () => ({ content: [{ type: "text", text: JSON.stringify(payment.getPaymentBudget()) }] }),
  );

  server.tool(
    "get_payment_quote",
    "Free: request and validate an unsigned x402 quote for a registered AgentToll endpoint path. Shows the quote and its price ceiling without using a private key or spending budget.",
    { path: z.string().describe("Concrete registered endpoint path with optional query, e.g. /api/price/eth or /api/base/fresh?minutes=5. Absolute URLs are not accepted. Paths by tool: " + QUOTE_PATHS) },
    { readOnlyHint: true },
    async ({ path }, { signal }) => ({ content: [{ type: "text", text: JSON.stringify(await payment.getPaymentQuote(path, { signal, headers: clientHeaders })) }] }),
  );

  paidTool(
    "get_price",
    "Spot price (USD) + 24h change for a crypto asset.",
    { symbol: z.string().describe("Ticker (eth, btc, sol...) or CoinGecko id") },
    async ({ symbol }, call) => ({
      content: [{ type: "text", text: await call(`/api/price/${encodeURIComponent(symbol)}`) }],
    }),
  );

  paidTool(
    "get_base_gas",
    "Base network gas price and latest block. Pass gasLimit to also get what a transaction that size would cost in ETH and USD.",
    {
      gasLimit: z
        .number()
        .int()
        .min(21_000)
        .max(30_000_000)
        .optional()
        .describe("Gas units to price: 21000 a transfer, ~65000 an ERC-20 transfer, 150000-300000 a swap"),
    },
    async ({ gasLimit }, call) => ({
      content: [{ type: "text", text: await call("/api/gas", { gasLimit }) }],
    }),
  );

  paidTool(
    "get_trending",
    "Tokens trending across the market right now.",
    { limit: z.number().int().min(1).max(25).optional().describe("Return only the top N tokens") },
    async ({ limit }, call) => ({
      content: [{ type: "text", text: await call("/api/trending", { limit }) }],
    }),
  );

  paidTool(
    "get_base_token_price",
    "Onchain USD price for any Base token by contract address.",
    { address: addressSchema.describe("Token contract address on Base (0x...)") },
    async ({ address }, call) => ({
      content: [{ type: "text", text: await call(`/api/base/token/${encodeURIComponent(address)}`) }],
    }),
  );

  paidTool(
    "get_base_address_info",
    "Base address snapshot: ETH balance, tx count, contract or EOA.",
    { address: addressSchema.describe("Address on Base (0x...)") },
    async ({ address }, call) => ({
      content: [{ type: "text", text: await call(`/api/base/address/${encodeURIComponent(address)}`) }],
    }),
  );

  paidTool(
    "get_fear_greed",
    "Crypto Fear & Greed index with yesterday comparison. Pass days to also get a daily history, which shows whether sentiment is turning.",
    { days: z.number().int().min(1).max(30).optional().describe("Days of daily history to include") },
    async ({ days }, call) => ({
      content: [{ type: "text", text: await call("/api/feargreed", { days }) }],
    }),
  );

  paidTool(
    "get_base_trending_pools",
    "Trending DEX pools on Base: price, 24h volume, liquidity.",
    { limit: z.number().int().min(1).max(20).optional().describe("How many pools to return (default 10)") },
    async ({ limit }, call) => ({
      content: [{ type: "text", text: await call("/api/base/trending", { limit }) }],
    }),
  );

  paidTool(
    "get_market_brief",
    "One-call market brief: prices, Base gas, Fear & Greed. Defaults to BTC/ETH/SOL; pass symbols to price whatever you actually track, at the same flat price.",
    {
      symbols: z
        .array(z.string())
        .max(6)
        .optional()
        .describe("Tickers or CoinGecko ids to price instead of the majors, e.g. ['eth','degen']"),
    },
    async ({ symbols }, call) => ({
      content: [
        { type: "text", text: await call("/api/brief", { symbols: symbols?.join(",") }) },
      ],
    }),
  );

  paidTool(
    "get_new_token_radar",
    "New token radar: the newest Base pools that already have real liquidity. It samples the latest provider listing, not every pool of the day. The default floor is $10k; raise it to cut more spam.",
    {
      minLiquidity: z.number().min(0).optional().describe("Liquidity floor in USD (default 10000)"),
      limit: z.number().int().min(1).max(30).optional().describe("How many pools to return (default 15)"),
    },
    async ({ minLiquidity, limit }, call) => ({
      content: [{ type: "text", text: await call("/api/base/radar", { minLiquidity, limit }) }],
    }),
  );

  paidTool(
    "get_try_premium",
    "Turkish lira premium: implied vs official USD/TRY via a crypto cross-rate. USDT is the reading desks quote, because it is what actually changes hands.",
    {
      asset: z
        .enum(["btc", "eth", "usdt", "usdc"])
        .optional()
        .describe("Which asset carries the cross-rate (default btc)"),
    },
    async ({ asset }, call) => ({
      content: [{ type: "text", text: await call("/api/try/premium", { asset }) }],
    }),
  );

  paidTool(
    "get_try_spread",
    "Turkish exchange spread: BTCTurk and Paribu's TRY quotes converted back to USD via the official rate and compared against the global price, so you can see which local exchange is charging the bigger premium.",
    {
      asset: z
        .enum(["btc", "usdt"])
        .optional()
        .describe("Which pair to check (default btc)"),
    },
    async ({ asset }, call) => ({
      content: [{ type: "text", text: await call("/api/try/spread", { asset }) }],
    }),
  );

  paidTool(
    "get_base_portfolio",
    "Observed Base holdings valued in USD: ETH plus indexed ERC-20 tokens, largest first. Totals and unpriced counts cover observed holdings only; read the partial and source coverage fields for bounded scans or missing holdings.",
    {
      address: addressSchema.describe("Address on Base (0x...)"),
      minValue: z
        .number()
        .min(0)
        .optional()
        .describe("USD floor per holding, which keeps airdropped spam out (default 1)"),
      limit: z.number().int().min(1).max(50).optional().describe("How many holdings to list (default 20)"),
    },
    async ({ address, minValue, limit }, call) => ({
      content: [
        {
          type: "text",
          text: await call(`/api/base/portfolio/${encodeURIComponent(address)}`, { minValue, limit }),
        },
      ],
    }),
  );

  paidTool(
    "check_token_safety",
    "Automated safety checks for a Base token: a simulated buy and sell to catch honeypots, buy/sell tax, contract verification, what the owner can still do, holder concentration, whether anyone can still withdraw the liquidity, and who deployed the contract - a token shipped from a wallet with a handful of transactions and dust in it is the shape most rugs share. The verdict is clear, caution, high-risk or insufficient-data — a token too new to check is never reported as clear.",
    { address: addressSchema.describe("Token contract address on Base (0x...)") },
    async ({ address }, call) => ({
      content: [
        { type: "text", text: await call(`/api/base/safety/${encodeURIComponent(address)}`) },
      ],
    }),
  );

  paidTool(
    "get_fresh_pools",
    "Pools read straight off Base seconds after they exist, before any indexer has them - the earliest possible signal that a token launched. Returns the launched token address (ready for check_token_safety), whether anyone has funded it yet, and whether its Uniswap v4 hook belongs to a launchpad used by many pools or is bespoke code shipped with this one token. USD liquidity is deliberately not claimed here; use get_new_token_radar for that, minutes later.",
    {
      minutes: z.number().int().min(1).max(60).optional().describe("How far back to look (default 10)"),
      limit: z.number().int().min(1).max(50).optional().describe("How many pools to return, youngest first (default 15)"),
      fundedOnly: z.boolean().optional().describe("Drop pools nobody has added liquidity to yet"),
    },
    async ({ minutes, limit, fundedOnly }, call) => ({
      content: [
        {
          type: "text",
          text: await call("/api/base/fresh", { minutes, limit, fundedOnly: fundedOnly === undefined ? undefined : String(fundedOnly) }),
        },
      ],
    }),
  );

  paidTool(
    "scout_new_tokens",
    "The radar and the safety check in one call: the newest Base pools above your liquidity floor, each returned with a safety verdict already attached (honeypot simulation, taxes, owner powers, holder concentration). One call instead of N+1. A pool whose check could not run is returned with safety: null, never dropped.",
    {
      minLiquidity: z.number().min(0).optional().describe("Liquidity floor in USD (default 15000)"),
      pools: z.number().int().min(1).max(4).optional().describe("How many of the top pools to check (default 3)"),
    },
    async ({ minLiquidity, pools }, call) => ({
      content: [{ type: "text", text: await call("/api/base/scout", { minLiquidity, pools }) }],
    }),
  );

  paidTool(
    "get_radar_scorecard",
    "Compare tokens in the latest published radar snapshots with current provider observations, grouped by their first observed safety verdict. Holding periods vary. Missing prices and outcomes remain null; liquidityGone means observed liquidity below $100, not proof that all liquidity disappeared. Coverage reports missing snapshots, unassessed tokens and unavailable quotes. Publication bytes are pinned to a git SHA.",
    { days: z.number().int().min(1).max(30).optional().describe("Number of latest published snapshot days, not a calendar lookback or fixed holding period (default 7)") },
    async ({ days }, call) => ({
      content: [{ type: "text", text: await call("/api/base/scorecard", { days }) }],
    }),
  );

  paidTool(
    "get_radar_history",
    "Read a published scout snapshot at an immutable git SHA, with provenance links and any recorded payment receipt. The SHA pins the published bytes; the receipt does not authenticate snapshot contents or prove capture time. Use this to inspect the observations behind get_radar_scorecard.",
    {
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("Snapshot day as YYYY-MM-DD (default: the most recent one)"),
    },
    async ({ date }, call) => ({
      content: [{ type: "text", text: await call("/api/base/radar/history", { date }) }],
    }),
  );

  paidTool(
    "resolve_basename",
    "Resolve a Basename both ways: pass a name (agenttoll.base.eth, or just agenttoll) to get its address and text records, or pass a 0x address to get its primary basename.",
    { query: z.string().describe("A basename or a 0x address") },
    async ({ query }, call) => ({
      content: [{ type: "text", text: await call(`/api/base/name/${encodeURIComponent(query)}`) }],
    }),
  );

  paidTool(
    "watch_base_address",
    "Paginated Base address activity. Pass the previous reply's opaque cursor as since and drain pages while hasMore is true. partial and coverage describe incomplete scans; deduplicate overlapping/replayed transactions by hash.",
    {
      address: addressSchema.describe("Address on Base (0x...)"),
      since: z.string().optional().describe("Opaque cursor from the previous reply, or an initial ISO timestamp"),
    },
    async ({ address, since }, call) => ({
      content: [
        {
          type: "text",
          text: await call(`/api/watch/address/${encodeURIComponent(address)}`, { since }),
        },
      ],
    }),
  );

  paidTool(
    "watch_new_tokens",
    "Base pools in the current liquidity-filtered radar listing that appeared since a cursor. Pass the previous reply's cursor as since. The ranked listing is always partial; coverage.complete is false and older or late-indexed pools can be absent.",
    { since: z.string().optional().describe("ISO timestamp cursor from the previous reply") },
    async ({ since }, call) => ({
      content: [{ type: "text", text: await call("/api/watch/radar", { since }) }],
    }),
  );

  paidTool(
    "watch_price_alert",
    "Cheap poll: has an asset moved past a threshold from your reference price? Returns triggered true/false.",
    {
      symbol: z.string().describe("Ticker (eth, btc, sol...) or CoinGecko id"),
      ref: z.number().positive().describe("Reference price in USD to compare against"),
      pct: z.number().min(0).optional().describe("Threshold in percent (default 2)"),
    },
    async ({ symbol, ref, pct }, call) => ({
      content: [
        {
          type: "text",
          text: await call(`/api/watch/price/${encodeURIComponent(symbol)}`, { ref, pct }),
        },
      ],
    }),
  );

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  // Clients that ask for settings pass the skipped ones as blanks.
  const setting = (name: string) => process.env[name]?.trim() || undefined;
  try {
    // Wallets often export the key without 0x. The library's own error would not name the setting.
    const digits = setting("AGENT_PRIVATE_KEY")?.replace(/^0x/i, "");
    if (digits !== undefined && !/^[0-9a-f]{64}$/i.test(digits)) {
      throw new Error("AGENT_PRIVATE_KEY must be 64 hexadecimal digits, with or without 0x. Remove it to use only the free tools.");
    }
    const timeoutMs = setting("AGENTTOLL_TIMEOUT_MS");
    const server = createAgentTollServer({
      privateKey: digits && `0x${digits}`,
      network: setting("AGENTTOLL_NETWORK"),
      baseUrl: setting("AGENTTOLL_URL"),
      recipient: setting("AGENTTOLL_RECIPIENT"),
      totalBudgetUsdc: setting("AGENTTOLL_BUDGET_USDC"),
      maxPerCallUsdc: setting("AGENTTOLL_MAX_PER_CALL_USDC"),
      timeoutMs: timeoutMs === undefined ? undefined : Number(timeoutMs),
    });
    await server.connect(new StdioServerTransport());
    console.error(`AgentToll MCP server ready — ${digits ? "bounded payments enabled" : "quote-only mode"}`);
  } catch (error) {
    console.error(`AgentToll MCP server could not start: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
