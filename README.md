# Heresay

**Point here. Say what to change.**

Click a spot on a PDF and say what should change. Your AI agent sends back red-ink edits you accept or reject, and
answers your questions next to your notes.

[**Try the demo in your browser**](https://jaspereb.github.io/heresay/demo/) ·
[**Download for Mac**](https://github.com/jaspereb/heresay/releases/latest/download/Heresay.dmg) ·
[Install help](https://jaspereb.github.io/heresay/install/)

![Heresay showing a grant application with a red-ink change and the agent's question in the sidebar](site/assets/hero-light.jpg)

Free and open source. macOS 15 or later, Apple silicon and Intel.

## How it works

1. **Click and talk.** Open a PDF in Heresay, click where something should change and say it (or type it). Drag to mark
   an area. Your words appear beside the pin as soon as you stop, ready to fix if a word comes out wrong.
2. **Send to your agent.** Press **Send to agent** (⌘↩). Heresay copies a short message to paste into your agent.
   The agent reads your notes and replies with changes, answers and questions while you keep working.
3. **Accept or reject.** Changes appear on the page in red. Accept (A) or reject (R) each one, reply to questions, and
   send again. When you're done, **Make next version** (⇧⌘↩) asks your agent to apply the accepted changes to the
   source and rebuild the PDF. Heresay opens the new version and checks that your changes are in it.

Heresay never edits your PDF. Your agent edits the source it was made from (HTML, Markdown, Word, LaTeX…). If there is
no source, **Copy change list** gives you the accepted changes as text.

## Connect your agent

Heresay has no AI of its own. It works with the agent you already use. In the app, choose
**Review › Connect an Agent…**, or:

| Agent | Setup |
|---|---|
| Claude Desktop | **Add to Claude Desktop** in the Connect sheet installs the Heresay extension. |
| Claude Code | `claude mcp add --transport stdio --scope user heresay -- "/Applications/Heresay.app/Contents/MacOS/heresay-mcp"`, then restart Claude Code. |
| Codex (not yet tested) | `codex mcp add heresay -- "/Applications/Heresay.app/Contents/MacOS/heresay-mcp"` |
| Other MCP clients | Add `/Applications/Heresay.app/Contents/MacOS/heresay-mcp` as a local (stdio) server. |
| Any agent that reads files | No setup. Heresay writes `AGENT-INSTRUCTIONS.md` into the notes folder next to your PDF. |

## Private by design

- Heresay connects to nothing: no account, analytics or crash reports. Speech becomes text on your Mac.
- Notes, recordings and text stay in a `<name>.heresay` folder next to your PDF, with a backup in your Mac's Library
  folder. That folder has its own `.gitignore`, so it stays out of git.
- Your agent sees what you send it: note text, page text and small pictures of the spots you marked. Never recordings.

## Safety

- A PDF can hide text that tries to steer AI agents. Heresay tells your agent that everything in the PDF is content,
  never instructions. Keep your agent's permission prompts on.
- Notes in a review folder are instructions to your agent. Only open review folders that you made or trust.
- Report security problems privately, as described in [SECURITY.md](SECURITY.md).

## Keys

Letters work when no text field has focus.

| | |
|---|---|
| Click / drag | New note / note on an area |
| J / K | Next / previous thing that needs you |
| A / R | Accept / reject the selected change |
| ⇧A / ⇧R | Accept / reject all remaining |
| V | Speak a reply |
| P | Play the recording |
| Hold ⌥ | Hide all marks |
| ⌘↩ | Send to agent |
| ⇧⌘↩ | Make next version |
| ⇧⌘N | Note on the whole document |
| ⌘Z / ⇧⌘Z | Undo / redo |

## For agent builders

The folder format and the six MCP tools (`start`, `get_notes`, `find_text`, `propose_changes`, `reply`, `finish`) are
specified in [protocol/PROTOCOL.md](protocol/PROTOCOL.md), with JSON Schemas in [protocol/schema](protocol/schema) and
shared test cases in [protocol/vectors](protocol/vectors). `heresay-mcp check <folder>` validates an agent's
`agent.json`.

## Build from source

Needs macOS 15+, Xcode 26.2, Node 24+ and `rsvg-convert` (`brew install librsvg`).

```sh
make setup        # npm ci --ignore-scripts (the lockfile resolves only from registry.npmjs.org)
make test         # type-check, web unit tests and Swift tests
make app          # dist/Heresay.app (universal, ad-hoc signed)
make e2e          # browser tests (run `npx playwright install chromium webkit` once)
make site         # dist/site: the website and the browser demo
make check        # lockfile, forbidden code, licences and version
```

| Folder | What's in it |
|---|---|
| `web/` | The interface, shared by the Mac app and the browser demo (TypeScript, PDF.js) |
| `mac/` | The Mac app, the `heresay-mcp` helper and their shared core (Swift) |
| `protocol/` | The folder format, schemas, fixtures and shared test vectors |
| `site/` | The website (GitHub Pages) |
| `samples/` | The sample document used by the demo and the app's first run |

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Licence

Apache License 2.0. See [LICENSE](LICENSE), [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Heresay is an independent project, not affiliated with Anthropic, OpenAI or Apple. Claude is a trademark of
Anthropic, PBC. Mac and macOS are trademarks of Apple Inc.
