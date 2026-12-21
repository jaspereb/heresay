# Heresay for Claude (test build)

Heresay as a plugin that runs inside the chat. Ask Claude to open a Heresay review and a PDF screen appears in the
conversation. Click a spot on a page, say or type what should change, and press Send. Claude gets the comment
straight away and answers with edits, shown in red on the page. You accept or reject each one. Every decision stays
in the Changes list, where you can revert it.

Nothing to install and no copy and paste: you add one web address to Claude, once.

Status: test build `3.0.0-test.1`. Checked end to end in Claude on the web (21 Dec 2026) and with a stand-in chat host.

## Add it to Claude

1. **Add it as a connector.** In Claude, go to **Customize › Connectors**. Select **Add**, then **Add custom
   connector**. Paste `https://heresay.heresay-plugin.workers.dev/mcp`, name it **Heresay** if Claude asks, and select
   **Add**. There's no sign-in.
2. **Start a review.** In any chat, type *Open a Heresay review*. Click **Open PDF** or **Try the sample**. Heresay
   moves into its own pane beside the chat, so it stays in view while Claude answers.
3. **Choose Always allow.** Click a spot, type a comment and press Enter. The first time, Claude asks whether Heresay
   may send it a message. Choose **Always allow**, and each comment goes straight to Claude from then on.

On a Claude Team or Enterprise plan, only an Owner can add a connector. The Free plan allows one custom connector.
These steps follow Claude's guide, [Add a connector that isn't in the directory](https://claude.com/docs/connectors/custom/add-unlisted)
(checked 21 Dec 2026).

Checked on Claude on the web. Claude's desktop and mobile apps also show connector screens, but Heresay hasn't been
checked there yet.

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
git clone https://github.com/jaspereb/heresay
cd heresay/plugin
npm ci
npx wrangler login
npm run deploy
```

Wrangler prints your server's address. Add `<that address>/mcp` to Claude as above. Opening the address itself in a
browser shows the same steps with your server's address filled in. The free Cloudflare plan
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

`node test/site-shots.mjs` retakes the website's pictures of Heresay (`site/assets/claude-*.jpg`) the same way.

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
