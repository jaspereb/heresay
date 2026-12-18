# Contributing

Thanks for helping. Issues and pull requests are welcome.

## Before you start

- **Never attach real documents** to issues or pull requests, and never put them in the repository. Make a small fake
  PDF instead. Everything in `protocol/fixtures/` and `samples/` is invented.
- **New runtime dependencies need an issue first.** The app uses only Apple frameworks and PDF.js, and that is on purpose.
- Contributions are accepted under the Apache License 2.0, section 5. There is no CLA.

## Build and test

Needs Node 24+, Xcode 26.2 and `rsvg-convert` (`brew install librsvg`).

```sh
make setup    # npm ci --ignore-scripts (install scripts never run)
make test     # tsc, web unit tests (node --test), swift test
make check    # lockfile, forbidden code and strings, licences, version
make app      # dist/Heresay.app (universal, ad-hoc signed)
make e2e      # Playwright on the demo; first: npx playwright install chromium webkit
```

## Ground rules for code

- The protocol in [protocol/PROTOCOL.md](protocol/PROTOCOL.md) is the contract between the app, the MCP server, the demo
  and agents. Change it there first, with its schemas and test vectors in `protocol/`.
- Web UI code shows text with `textContent` only. `innerHTML`, `eval` and similar are refused by `make check`.
- The Mac app and `heresay-mcp` contain no networking code.
- Pin exact versions. `package-lock.json` may only resolve from `https://registry.npmjs.org/`.
