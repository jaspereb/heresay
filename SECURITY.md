# Security

## Reporting a problem

Please report security problems privately, through GitHub's
[Report a vulnerability](https://github.com/jaspereb/heresay/security/advisories/new) form. Don't open a public issue.

- Don't attach private documents. If a PDF is needed to show the problem, make a small fake one.
- You'll get an acknowledgement within 7 days. This is a one-person project, so fixes are best effort. There is no bounty.

## What is in scope

- The Mac app (`Heresay.app`), including its web view, the `heresay://` scheme and the bridge between them.
- The MCP server (`heresay-mcp`).
- The browser demo and the website.
- The build and release pipeline (GitHub Actions, the published downloads and their checksums).

Only the latest release is supported.

## How Heresay protects you

- PDFs and everything an agent writes are treated as untrusted. The native side checks every rule.
- The app has no networking code. The web view can only load files from inside the app.
- The MCP server can only read a review folder and write that folder's `agent.json`. It can't run commands, fetch URLs
  or delete files.
- Recordings and transcripts stay on your Mac, in the review folder. Speech is turned into text on the device.

Keep your agent's own permission prompts switched on: Heresay can't control what your agent does with what you send it.

Notes in a review folder (`<name>.heresay`) are instructions to your agent. Heresay can't tell whether a review folder
that came from someone else (a zip, a shared or synced folder, a repository) was made by you, so only open review
folders that you made or trust.
