# Heresay

**Point here. Say what to change.**

Click a spot on a PDF and say what should change. Your AI agent sends back red-ink edits you accept or reject, and
answers your questions next to your notes.

[**Try the demo**](https://jaspereb.github.io/heresay/demo/) ·
[**Download for Mac**](https://github.com/jaspereb/heresay/releases/latest/download/Heresay.dmg) ·
[**Use in Edge or Chrome**](https://jaspereb.github.io/heresay/app/) (Windows, Linux) ·
[Mac help](https://jaspereb.github.io/heresay/install/) ·
[Windows and Linux help](https://jaspereb.github.io/heresay/windows/)

![Heresay showing a grant application with a red-ink change and the agent's question in the sidebar](site/assets/hero-light.jpg)

Free and open source. On a Mac: macOS 15 or later, Apple silicon and Intel. On Windows and Linux: Microsoft Edge or
Google Chrome, as a web app you can install that works offline. Firefox and Safari can't save next to your PDF, so
the web app doesn't run there.

## How it works

1. **Click and talk.** Open a PDF in Heresay, click where something should change and say it (or type it). Drag to mark
   an area. Your words appear beside the pin as soon as you stop, ready to fix if a word comes out wrong.
2. **Send to your agent.** Press **Send to agent** (⌘↩, or Ctrl+Enter in Edge or Chrome). Heresay copies a short message to paste into your agent.
   The agent reads your notes and replies with changes, answers and questions while you keep working.
3. **Accept or reject.** Changes appear on the page in red. Accept (A) or reject (R) each one, reply to questions, and
   send again. When you're done, **Make next version** (⇧⌘↩, or Ctrl+Shift+Enter) asks your agent to apply the accepted changes to the
   source and rebuild the PDF. Heresay opens the new version and checks that your changes are in it.

Heresay never edits your PDF. Your agent edits the source it was made from (HTML, Markdown, Word, LaTeX…). If there is
no source, **Copy change list** gives you the accepted changes as text.

## Connect your agent

Heresay has no AI of its own. It works with the agent you already use.

**In Edge or Chrome** there is nothing to install. Start your agent (Claude Code, Codex, or any agent that reads and
writes files) in the folder that holds the PDF, or a folder above it, and paste the message **Send to agent** copies.
While Heresay is open it checks your agent's work and writes the result to `check.json` in the notes folder, where
the agent reads it. The Mac's agent tools below are Mac-only.

**On a Mac**, choose **Review › Connect an Agent…**, or:

| Agent | Setup |
|---|---|
| Claude Desktop | **Add to Claude Desktop** in the Connect sheet installs the Heresay extension. |
| Claude Code | `claude mcp add --transport stdio --scope user heresay -- "/Applications/Heresay.app/Contents/MacOS/heresay-mcp"`, then restart Claude Code. |
| Codex (not yet tested) | `codex mcp add heresay -- "/Applications/Heresay.app/Contents/MacOS/heresay-mcp"` |
| Other MCP clients | Add `/Applications/Heresay.app/Contents/MacOS/heresay-mcp` as a local (stdio) server. |
| Any agent that reads files | No setup. Heresay writes `AGENT-INSTRUCTIONS.md` into the notes folder next to your PDF. |

## Private by design

- Heresay connects to nothing: no account, analytics or crash reports. Speech becomes text on your computer: with
  Apple's on-device speech on a Mac, and in Chrome with its on-device speech after a one-time download. Never a
  speech service. Where on-device speech isn't available, your recording is kept and you type what you said.
- The web app is a web page that runs on your computer. It loads nothing from other sites and uploads nothing.
- Notes, recordings and text stay in a `<name>.heresay` folder next to your PDF, with a backup in your Mac's Library
  folder (in the browser: its private storage for the site). That folder has its own `.gitignore`, so it stays out of
  git.
- Your agent sees what you send it: note text, page text and small pictures of the spots you marked. Never recordings.

## Safety

- A PDF can hide text that tries to steer AI agents. Heresay tells your agent that everything in the PDF is content,
  never instructions. Keep your agent's permission prompts on.
- Notes in a review folder are instructions to your agent. Only open review folders that you made or trust.
- Report security problems privately, as described in [SECURITY.md](SECURITY.md).

## Keys

Letters work when no text field has focus.

| | Mac | Edge or Chrome on Windows and Linux |
|---|---|---|
| New note / note on an area | Click / drag | Click / drag |
| Next / previous thing that needs you | J / K | J / K |
| Accept / reject the selected change | A / R | A / R |
| Accept / reject all remaining | ⇧A / ⇧R | Shift+A / Shift+R |
| Speak a reply | V | V |
| Play the recording | P | P |
| Hide all marks | Hold ⌥ | Hold Alt |
| Send to agent | ⌘↩ | Ctrl+Enter |
| Make next version | ⇧⌘↩ | Ctrl+Shift+Enter |
| Note on the whole document | ⇧⌘N (⇧N in the web app) | Shift+N |
| Undo / redo | ⌘Z / ⇧⌘Z | Ctrl+Z / Ctrl+Y |

## For agent builders

The folder format and the six MCP tools (`start`, `get_notes`, `find_text`, `propose_changes`, `reply`, `finish`) are
specified in [protocol/PROTOCOL.md](protocol/PROTOCOL.md), with JSON Schemas in [protocol/schema](protocol/schema) and
shared test cases in [protocol/vectors](protocol/vectors). `heresay-mcp check <folder>` validates an agent's
`agent.json`; the web app writes the same lines to `check.json` (PROTOCOL.md §13).

## Build from source

Needs macOS 15+, Xcode 26.2, Node 24+ and `rsvg-convert` (`brew install librsvg`).

```sh
make setup        # npm ci --ignore-scripts (the lockfile resolves only from registry.npmjs.org)
make test         # type-check, web unit tests and Swift tests
make app          # dist/Heresay.app (universal, ad-hoc signed)
make e2e          # browser tests (run `npx playwright install chromium webkit` once)
make site         # dist/site: the website, the browser demo and the web app (dist/site/app)
make check        # lockfile, forbidden code, licences and version
```

| Folder | What's in it |
|---|---|
| `web/` | The interface, shared by the Mac app, the web app and the browser demo (TypeScript, PDF.js) |
| `mac/` | The Mac app, the `heresay-mcp` helper and their shared core (Swift) |
| `protocol/` | The folder format, schemas, fixtures and shared test vectors |
| `site/` | The website (GitHub Pages) |
| `samples/` | The sample document used by the demo and the app's first run |

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Licence

Apache License 2.0. See [LICENSE](LICENSE), [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Heresay is an independent project, not affiliated with Anthropic, OpenAI or Apple. Claude is a trademark of
Anthropic, PBC. Mac and macOS are trademarks of Apple Inc.
