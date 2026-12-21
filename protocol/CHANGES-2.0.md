# Protocol changes in 2.0

Heresay 2.0 adds the browser app (Chrome and Edge, mainly for Windows and Linux). Every file stays format 1, and a folder made by either app opens in the other. This lists what changed in `PROTOCOL.md` and why.

1. **"The app" means both apps.** The browser app reads and writes the same folder through the browser's File System Access API (§13).
2. **`audio/<id>.webm` (§1).** A recording is `.m4a` (AAC) or, from a browser that can't record AAC, `.webm` (Opus). One file per id; readers try `.m4a` first. `notes.json` names recordings by id only, so its closed schema doesn't change. Mac 1.0 shows such a note's words but can't play it; Mac 2.0 plays both.
3. **`.crswap` files (§1, §13.1).** The browser writes through `<name>.crswap` and a crash can leave one behind. Everyone ignores them; the browser app removes leftovers of its own files at open, and nothing else.
4. **`check.json` (§1, §13.2, `schema/check.schema.json`).** Written only by the browser app while a review is open, in place of `heresay-mcp check`. It carries the SHA-256 of the `agent.json` it checked, so an agent acts only on a report about its own latest write. Mac 2.0 deletes a leftover one at open; at round start the browser app deletes it and writes a new one.
5. **No lock, no file modes, no fallback folder in the browser (§2, §13.1).** Moves at round start are copy-then-remove, finished at the next open if a crash cut them off.
6. **Two fills of `AGENT-INSTRUCTIONS.md` (§11, §13.3, `vectors/instructions.json`).** The template doesn't change. The Mac fills its three placeholders as in 1.0. The browser replaces the template's two-line check paragraph with its own paragraph (read `check.json`, compare the hash, ignore `.crswap`, write UTF-8), then fills `{{pdfName}}`. Both apps rewrite the file at open when it differs from their own fill.
7. **Browser messages (§11).** Send and Make next version name the PDF by the allowed folder's name and the path inside it, plus the review id, because a page can't see full paths. The fix request points at `check.json`.
8. **`/audio/<id>` scheme route (§12).** Mac 2.0 serves `.m4a` or `.webm` for an id; `/audio/<id>.m4a` stays as an alias.
9. **`agent.json` must be UTF-8 (§13.4).** A UTF-8 byte order mark is skipped; UTF-16 (Windows PowerShell 5's default) is refused with a line that says how to fix it. Both apps, pinned by `vectors/check.json`.
