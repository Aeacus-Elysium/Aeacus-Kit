# @aeacus/mcp

MCP server exposing the buyer runtime to agents (ARCHITECTURE §6.7): `aeacus_find_sellers`, `aeacus_buy`,
`aeacus_get_pact`, `aeacus_await` (verdict, then settle / release / refund), `aeacus_release`, `aeacus_dispute`
and `aeacus_get_certificate`. Build it with `createServer({ agent })` from an `@aeacus/agent` instance.
