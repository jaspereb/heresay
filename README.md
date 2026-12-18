# Heresay

Click a spot on a PDF and say what should change. Your AI agent sends back red-ink edits you accept or reject.

Heresay is a free, open-source Mac app (macOS 15 or later), with a browser demo. It is being built and is not ready to use yet.

## How it works

1. Open a PDF in Heresay. Click where something should change and say what you want, or type it.
2. Press **Send to agent**. Your agent (Claude Code, Claude Desktop, Codex or any MCP client) reads your notes from a
   folder next to the PDF and proposes changes.
3. The changes appear on the page in red. Accept or reject each one, reply, and send again.

Heresay itself never uploads anything. Your notes, recordings and transcripts stay in a `<name>.heresay` folder beside
the PDF. Your agent sees what you send it.

## Build from source

Needs Node 24+, Xcode 26.2 and `rsvg-convert` (`brew install librsvg`).

```sh
make setup        # npm ci --ignore-scripts
make test         # type-check, web unit tests, Swift tests
make app          # dist/Heresay.app
make check        # lockfile, forbidden code, licences, version
```

The file format agents read and write is in [protocol/PROTOCOL.md](protocol/PROTOCOL.md).

## Licence

Apache License 2.0. See [LICENSE](LICENSE), [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Report security problems as described in [SECURITY.md](SECURITY.md).

Heresay is an independent project. It is not made by or affiliated with Apple, Anthropic or OpenAI.
