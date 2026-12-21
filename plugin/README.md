# Heresay for Claude (test build)

Heresay as a plugin that runs inside the chat. Ask Claude to open a Heresay review and a PDF screen appears in the
conversation. Click a spot on a page, say or type what should change, and press Send. Claude gets the comment
straight away and answers with edits, shown in red on the page. You accept or reject each one. Every decision stays
in the Changes list, where you can revert it.

Nothing to install and no copy and paste: you add one web address to Claude, once.

Status: test build `3.0.0-test.1`. Checked end to end in Claude on the web (21 Dec 2026) and with a stand-in chat host.

## Add it to Claude

1. In Claude, open **Settings → Connectors → Add custom connector**.
2. Name: `Heresay`. URL: `https://heresay.heresay-plugin.workers.dev/mcp`. Leave the advanced settings empty and add it.
3. In a new chat, ask: *"Open a Heresay review."* The review screen appears in the chat.
4. Click **Try the sample**, or **Open a PDF**. Heresay moves into its own pane beside the chat, so it stays in view
   while Claude answers.
5. Click a spot, type a comment, press Enter. The first time, Claude asks whether Heresay may send it a message.
   Choose **Always allow**: after that, each comment goes straight to Claude.

Checked on Claude on the web. Claude's desktop and mobile apps also show plugin screens, but Heresay hasn't been
checked there yet. On a Team or Enterprise plan, an owner may have to allow custom connectors first.

## What Claude gets, and what it doesn't

- Your PDF stays in the review screen, in your browser. It is never uploaded.
- Claude gets each comment, the line of text at the pin and the words around it, and any page it asks to read.
- Edits and page text pass through the Heresay server in memory, on their way between Claude and your screen. The
  server keeps nothing: no database, no logs of content.
- Dictation uses your browser's own speech recognition on your computer. If that isn't available, the mic stays off.
  Heresay never sends audio anywhere.

## How it works

```
Claude ──(plugin protocol, /mcp)──▶ Heresay server (Cloudflare Worker) ◀──(live link, /ws/<review>)── review screen in the chat
   ▲                                                                                                          │
   └───────────────────────────── your comment, sent as a chat message ───────────────────────────────────────┘
```

- `open_review` shows the screen and gives it a review id (random, 128 bits).
- The screen sends each comment to the chat as a message the moment you press Send. If Claude is busy, it waits and
  tries again.
- Claude calls `propose_edit`, `reply`, `read_page` or `list_changes` with the review id. The server passes the call
  to that review's screen over its live link and returns the screen's answer, for example "e3 shown in red" or
  "couldn't find those words".
- When you accept, reject or revert an edit, the screen tells Claude, so it knows the state of every change.

## Run your own server

You need a free Cloudflare account and Node.js 22 or later.

```bash
cd plugin
npm ci
npx wrangler login
npm run deploy
```

Wrangler prints your server's address. Add `<that address>/mcp` to Claude as above. The free Cloudflare plan
allows 100,000 requests a day.

To run it on your own computer for development: `npm run dev`, then use `http://127.0.0.1:8787/mcp`.

## Test it

```bash
npm run typecheck
npm run dev                              # in one terminal
node test/e2e.mjs http://127.0.0.1:8787  # in another
```

`test/e2e.mjs` opens the screen in a headless Chrome inside a stand-in chat host (`test/host.html`), plays the part
of Claude over HTTP, and checks the whole loop: comment sent, edit shown in red, accept, revert, reply, page read,
and a busy chat. It needs Google Chrome installed.

## Versions

| Package | Version |
| --- | --- |
| @modelcontextprotocol/ext-apps | 2.2.0 |
| pdfjs-dist | 6.5.438 |
| wrangler | 4.176.0 |
| esbuild | 0.28.2 |
| typescript | 7.1.2 |
| @playwright/test | 1.66.0 |

Packages come only from registry.npmjs.org (`plugin/.npmrc`). The licences of the code bundled into the review
screen are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
