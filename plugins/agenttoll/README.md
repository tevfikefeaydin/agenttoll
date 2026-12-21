# AgentToll Base Pools

Compare [Base Scout](https://agenttoll.app/base-scout.html) and [Watch Radar](https://agenttoll.app/watch-radar.html) from Claude Code. This plugin provides a skill with no hooks, executable scripts, bundled credentials or wallet setup.

Run `/plugin marketplace add tevfikefeaydin/agenttoll` and then `/plugin install agenttoll@agenttoll-tools`.

Ask “Get a free unsigned quote for three new Base pools above $25,000 in liquidity. Do not pay.” The skill can use public HTTP quotes without MCP. Paid reports require a separately configured [AgentToll MCP server](https://agenttoll.app/#mcp) and spending authorization. Configure the server separately with `npx -y @tevfikefenew/agenttoll-mcp@0.14.2`. Pool coverage is partial.
