# Security

## Reporting a problem

Please report security problems privately, through GitHub's
[Report a vulnerability](https://github.com/jaspereb/heresay/security/advisories/new) form. Don't open a public issue.

- Don't attach private documents. If a PDF is needed to show the problem, make a small fake one.
- You'll get an acknowledgement within 7 days. This is a one-person project, so fixes are best effort. There is no bounty.

## What is in scope

- The Mac app (`Heresay.app`), including its web view, the `heresay://` scheme and the bridge between them.
- The MCP server (`heresay-mcp`).
- The web app for Edge and Chrome (`/app/` on the website), including its service worker and offline copy.
- The browser demo and the website.
- The build and release pipeline (GitHub Actions, the published downloads and their checksums).

Only the latest release is supported.

## How Heresay protects you

- PDFs and everything an agent writes are treated as untrusted. The native side checks every rule.
- The app has no networking code. The web view can only load files from inside the app.
- The MCP server can only read a review folder and write that folder's `agent.json`. It can't run commands, fetch URLs
  or delete files.
- Recordings and transcripts stay on your computer, in the review folder. Speech is turned into text on the device,
  never by a speech service.
- The web app loads only its own files, under a strict Content Security Policy, and has no code that sends data
  anywhere. Its offline copy checks each file against a list of hashes built into the app.
- The web app asks only for folders you choose, and only when you click. It writes only inside the PDF's
  `<name>.heresay` folder, and refuses to write through links that lead outside it.

## The web app's address

The web app runs at https://jaspereb.github.io/heresay/app/. Browsers treat `jaspereb.github.io` as one site, shared
with the author's other GitHub Pages sites, some of which load scripts from other companies. Folder access you give
Heresay belongs to that site, so script on those pages could in principle use it. Heresay's own pages load no outside
code, use a strict Content Security Policy, and keep folder access only in the browser's storage under Heresay's own
names. You can take access back at any time in your browser's site settings for `jaspereb.github.io`; clearing that
site's data also removes Heresay's recent list and backups. Files Heresay writes from the browser take the folder's
normal permissions: the browser can't make them private to you.

Keep your agent's own permission prompts switched on: Heresay can't control what your agent does with what you send it.

Notes in a review folder (`<name>.heresay`) are instructions to your agent. Heresay can't tell whether a review folder
that came from someone else (a zip, a shared or synced folder, a repository) was made by you, so only open review
folders that you made or trust.
