# AgentToll MCP

**Screen new Base pools with [Base Scout](https://agenttoll.app/base-scout.html) and follow new listings with [Watch Radar](https://agenttoll.app/watch-radar.html).** Connect an MCP client over stdio to inspect token risks, track pool activity and query Base mainnet data.

[Free example report](https://agenttoll.app/inspect.html) · [All 23 tools](#tools) · [Official MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.tevfikefeaydin%2Fagenttoll/versions/latest) · [GitHub](https://github.com/tevfikefeaydin/agenttoll)

| Your question | MCP tool | Price in USDC |
| --- | --- | ---: |
| Which new pools meet my liquidity floor, and which risks were detected? | `scout_new_tokens` | 0.008 per call |
| Which pools appeared in the ranked sample since my last check? | `watch_new_tokens` | 0.003 per poll |
| What risks were detected for a specific token contract? | `check_token_safety` | 0.003 per call |
| What would a call cost? How much budget remains? | `get_payment_quote`, `get_payment_budget` | Free |

Start without a wallet. The two free tools work without an API key. The other 21 tools use x402 v2 and charge real USDC on Base mainnet when you enable payments.

## Start without a wallet

Use Node.js 22 or newer. Leave `AGENT_PRIVATE_KEY` unset. Add the `agenttoll` entry to your MCP client's configuration and restart the client.

```json
{
  "mcpServers": {
    "agenttoll": {
      "command": "npx",
      "args": ["-y", "@tevfikefenew/agenttoll-mcp@0.14.2"]
    }
  }
}
```

If your client asks for a launch command, use the following instead. The process waits for MCP messages on standard input.

```bash
npx -y @tevfikefenew/agenttoll-mcp@0.14.2
```

**First start.** The first start downloads the package, which can take half a minute. If your client gives up sooner, run the command above once in a terminal, press Ctrl+C when it says the server is ready, and restart the client. If it later says `agenttoll-mcp: not found`, that download was cut off: delete the `_npx` folder inside the directory that `npm config get cache` prints, then start again.

**Upgrading from the unscoped package?** Replace the package argument with `@tevfikefenew/agenttoll-mcp@0.14.2` and restart the server. The executable name and environment variables stay the same.

### Try a free price comparison

> Use only get_payment_quote. Compare one Base Scout screen of up to three pools with at least $25,000 in liquidity against four Watch Radar polls. Do not sign or pay.

The agent needs two quotes. Pass each object separately to `get_payment_quote`.

```json
{"path":"/api/base/scout?minLiquidity=25000&pools=3"}
```

```json
{"path":"/api/watch/radar"}
```

At the listed rates, one screen costs **0.008 USDC** and four polls cost **0.012 USDC**. Getting the quotes costs nothing. The tool accepts registered paths only. It never signs a payment or reserves funds. Use `get_payment_budget` to check the session balance.

## Base pool research

### Base Scout

Ask for a shortlist when you want liquidity and token risks in one response. This example requests up to three pools with at least $25,000 in reported liquidity.

**Paid tool** — `scout_new_tokens`

```json
{"minLiquidity":25000,"pools":3}
```

The default is three pools with a $15,000 floor. You can request one to four. Read `failed`, `warnings` and `unchecked` together. For example, `"unchecked": ["concentration"]` means holder concentration is unknown. If `safety` is null, the assessment was unavailable. Even a clear verdict cannot guarantee safety.

[Explore the Scout example](https://agenttoll.app/base-scout.html)

### Watch Radar

Use `watch_new_tokens` for changes since your previous observation. Each poll is a separate paid call, **including a poll that returns zero matches**. Choose a polling limit before automating.

1. Start with `{}`. Process the returned pools before saving the ISO `cursor`.
2. For the next poll, pass the saved value as `since`. The timestamp below is illustrative.
3. Store the new cursor after processing the response. Stop if the payment outcome is uncertain.

```json
{"since":"2026-08-05T13:01:33Z"}
```

Both tools sample a ranked listing. Liquidity filters and late indexing can hide new pools. An empty result only means the sample had no matches. Scout selects its own pools. To investigate a particular Radar result, use its token contract address with `check_token_safety`.

[Explore the Radar example](https://agenttoll.app/watch-radar.html) · [Base pool agent skill](https://agenttoll.app/agenttoll-base-pools.md) · [API catalog](https://agenttoll.app/api/catalog)

## Configuration and payment limits

To enable payments, supply a dedicated funded wallet through your client's secret store and set a finite session budget. Keep keys out of shared configuration, chat and logs. The wallet needs a little USDC on Base and no ETH.

Settings go in the `env` object of the `agenttoll` entry. This example caps a session at the listed cost of one Scout screen and four Radar polls:

```json
"env": {
  "AGENT_PRIVATE_KEY": "0x...",
  "AGENTTOLL_BUDGET_USDC": "0.02",
  "AGENTTOLL_MAX_PER_CALL_USDC": "0.008"
}
```

If your client can read a secret store or an environment variable, refer to that instead of writing the key in the file. Claude Code expands `"${AGENT_PRIVATE_KEY}"` in `.mcp.json`.

For a self-hosted testnet service, configure `AGENTTOLL_URL`, `AGENTTOLL_NETWORK=base-sepolia` and the trusted `AGENTTOLL_RECIPIENT`. The hosted API accepts mainnet USDC only. Base data comes from mainnet even when a self-hosted service accepts testnet payments.

| Setting | Behavior |
| --- | --- |
| AGENT_PRIVATE_KEY | Optional paying-wallet secret. Omit for quote-only use. |
| AGENTTOLL_URL | API origin. Defaults to https://agenttoll.app. |
| AGENTTOLL_NETWORK | base (default) or base-sepolia. Must match the service's payment network. |
| AGENTTOLL_RECIPIENT | Required trusted receiver for a custom origin. The hosted service uses the built-in trusted recipient. |
| AGENTTOLL_BUDGET_USDC | Session limit of 1 USDC by default. Use up to six decimal places. Zero disables payments. |
| AGENTTOLL_MAX_PER_CALL_USDC | Optional lower ceiling. A server quote can never exceed its registered endpoint price. |
| AGENTTOLL_TIMEOUT_MS | Total quote/sign/retry/body deadline, default 30000. Accepts an integer 1–300000. |

The client verifies the registered route, origin, exact USDC amount, network, asset and recipient before signing. Redirects and unrecognized payment methods are rejected. Concurrent calls reserve budget atomically. Cancellation from the MCP client propagates to HTTP and prevents signing a quote that arrives later.

The budget is in memory per server instance. Unsigned failures release their reservation; signed failures or a still-pending signature at timeout/cancellation remain reserved because the authorization may still be redeemable. get_payment_budget reports totalUsdc, spentUsdc, reservedUsdc and remainingUsdc. Restarting creates a new budget; it does not reconcile or revoke old authorizations.

x402 v2 uses PAYMENT-REQUIRED for the quote, PAYMENT-SIGNATURE for the retry and PAYMENT-RESPONSE for the receipt. Handler failures before settlement are not billed. A signed timeout or lost settlement response may have an unknown outcome. Check the wallet, or the settlementTransaction in the answer if there is one, before retrying.

## Tools

| Tool | USDC per call |
| --- | --- |
| `get_payment_budget` | free |
| `get_payment_quote` | free |
| `get_price` | $0.001 |
| `get_base_gas` | $0.001 |
| `get_trending` | $0.002 |
| `get_base_token_price` | $0.001 |
| `get_base_address_info` | $0.001 |
| `get_fear_greed` | $0.001 |
| `get_base_trending_pools` | $0.002 |
| `get_market_brief` | $0.005 |
| `get_new_token_radar` | $0.003 |
| `get_try_premium` | $0.002 |
| `get_try_spread` | $0.002 |
| `get_base_portfolio` | $0.003 |
| `check_token_safety` | $0.003 |
| `scout_new_tokens` | $0.008 |
| `get_fresh_pools` | $0.004 |
| `get_radar_history` | $0.002 |
| `get_radar_scorecard` | $0.005 |
| `resolve_basename` | $0.001 |
| `watch_base_address` | $0.002 |
| `watch_new_tokens` | $0.003 |
| `watch_price_alert` | $0.001 |

Optional parameters do not change registered prices. Tool schemas describe accepted inputs; the [catalog](https://agenttoll.app/api/catalog) lists routes and parameters.

watch_base_address returns an opaque cursor. Pass it unchanged as since and drain pages while hasMore is true before resuming scheduled polling. Each call reads one provider page, with a 120-second overlap and at most 100 remembered transaction hashes. Deduplicate by hash yourself and inspect partial, coverage.complete and coverage.replayPossible. Indexer gaps and older reorganizations are outside that coverage. An initial ISO timestamp is also accepted.

watch_new_tokens uses an ISO cursor over the current ranked radar listing. It is always partial: late-indexed or omitted pools can be missed. watch_price_alert reports threshold status and does not use a cursor.

get_radar_scorecard uses the latest N published snapshot days, not a calendar lookback or fixed holding period. It reports missing snapshots, unassessed tokens and unavailable prices. Null outcomes are not losses; liquidityGone=true means observed liquidity below $100 in the selected provider pair. get_radar_history pins published content to a git SHA. A payment transaction does not authenticate snapshot contents or prove capture time.

Data responses include freshness/network/request metadata; structured API errors include code, retryable, retryAfter and requestId. /api/health is liveness; the free /api/ready checks the facilitator and Base RPC with a bounded probe and a 15-second cache.

## Build and release

The repository build synchronizes the endpoint manifest, payment policy and package version before compiling. Versions up to 0.14.2 install the MCP, x402 and wallet libraries from npm. In later versions the build copies them, at the versions in mcp/package-lock.json, into one readable file, so users install nothing else, and THIRD-PARTY-LICENSES.txt lists them. A security fix in one of them then reaches users only with a new release; CI audits these versions.

After changing mcp/package.json, run `npm run generate` from the repository root to synchronize runtime version data and mcp/server.json. The release workflow checks the tag, generated artifacts, tests and types, then builds MCP once. `npm run smoke:mcp -- --artifact-dir <directory>` packs that build, installs the actual archive in a fresh temporary project outside ancestor dependency trees, checks that it installs no dependencies, and tests the real stdio process. Seven offline cases cover keyless quote/budget inspection, a normal synthetic payment, and budget, recipient, price, timeout and cancellation rejection. Runtime network connections are blocked and signing uses ephemeral unfunded keys.

The workflow publishes the exact verified tarball with provenance, then downloads the explicit public npm version, compares SHA-512 integrity against the tested bytes, and repeats consumer checks. A changed artifact or mismatched `mcp-v<version>` tag stops publication. Registry metadata is a separate publication; the presence of server.json does not establish a public MCP Registry listing.

MIT — [source](https://github.com/tevfikefeaydin/agenttoll).
