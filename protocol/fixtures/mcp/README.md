# Captured MCP handshakes (check D3)

Golden files for `heresay-mcp`. Each line is `{"dir": "in" | "out", "m": <JSON-RPC message>}`; `in` is client to server.
`mac/Tests/HeresayMCPTests` and `scripts/mcp-smoke.mjs` replay the `in` messages against the server.

- `claude-code-2.1.347-initialize.jsonl`: Claude Code 2.1.347 against a logging stub that answered `server/discover`
  with -32601. The client fell back to `initialize` (2025-11-25), `notifications/initialized`, `tools/list` and
  `tools/call` (of the stub's `ping` tool). Captured 2026-12-18.
- `claude-code-2.1.347-discover.jsonl`: Claude Code 2.1.347 against `heresay-mcp`, which answers `server/discover`.
  The client sent no `initialize`: `tools/list` and `tools/call` followed directly, each carrying
  `_meta["io.modelcontextprotocol/protocolVersion"] = "2026-07-28"` and the client's info and capabilities.
  `{{pdf}}` stands for the review's PDF path. Only the client's messages are kept. Captured 2026-12-18.

Claude Desktop is not captured yet (it needs the extension installed in a real Claude Desktop).
