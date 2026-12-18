# Changes from ARCHITECTURE

Where the architecture was unclear, incomplete or wrong, W0 chose the simplest fix and wrote it down here.
`protocol/PROTOCOL.md` and the files in `protocol/schema/` and `protocol/vectors/` are now the contract; this file says
how they differ from the architecture they came from.

## Normalisation (PROTOCOL.md §9.1, `vectors/normalize.json`)

1. NFKC runs one grapheme cluster at a time, then the quote and dash map, then the "drop" set. So `″` (double prime)
   becomes `''` (two apostrophes), because NFKC turns it into two primes first.
2. "Between two letters" (the line-end hyphen rule) means: the first code point of the neighbouring cluster has
   General Category L.
3. Whitespace means `\p{White_Space}`.
4. A soft hyphen at a line end becomes a space, so tier 1 keeps the break; tier 2 still matches. An en dash at a line
   end is joined like a hyphen.
5. Tier 2 lowercases each cluster with the default (not locale) mapping, then keeps only `\p{L}` and `\p{N}` code
   points. No final-sigma rule; `İ` becomes `i`.
6. Offsets: each output code unit maps back to its cluster's span in the raw text; a whitespace run maps to the whole
   run. A match `[a, b)` in normalised text maps to `[start(a), end(b − 1))` in the raw text.

## Finding a quote (PROTOCOL.md §9.2, `vectors/anchor.json`)

7. A quote needs at least 3 code points after tier 1 normalisation, else `QUOTE_TOO_SHORT`.
8. Search is plain UTF-16 code-unit search; overlapping matches count. A quote that is empty after tier 2 matches nothing.
9. "Inside the hint" means wholly inside it.
10. `otherPages` uses the same tier 1 then tier 2 search on every other page.
11. The "closest passages" offered after `QUOTE_NOT_FOUND` are not in the vectors (they are a UI hint, not a contract).

## Word diff (PROTOCOL.md §9.3, `vectors/diff.json`)

12. The architecture named a word diff but did not define it. Now: tokens are whitespace runs, runs of
    `\p{L}\p{M}\p{N}`, each CJK character on its own, and every other code point on its own. LCS on tokens (suffix
    table; on ties, delete first). Hunks next to each other, or separated only by unchanged whitespace, merge. Output
    is `{start, end, insert}` in UTF-16 offsets of the old text.

## Status (PROTOCOL.md §6, `vectors/status.json`)

13. Only valid agent items count: a bad id, a `rev` above the note's `sentRev`, a change with neither `quote` nor
    `describe`, or an item naming another note is ignored.
14. An `agent.json` with no `finished` means "waiting".
15. Thread order within one rev: the user's item, then the agent's changes, then its messages.

## Schemas and files

16. `notes.json` and `text.json` schemas are closed (`additionalProperties: false`), matching the bridge rule "unknown
    keys are refused". `agent.json` is open: readers ignore unknown keys, so agents can add their own.
17. In `agent.json` only `format` and `round` are required; `agent`, `changes`, `messages`, `finished`, `applied` and
    a change's `why` are optional.
18. A reply has an optional `state` (transcription of a spoken reply). `earlier[].kind` also allows `"change"`.
19. `check` lists quote changes only (a described change has no text to look for).
20. A typed note has `audio: null`, and `transcript.engine` and `transcript.locale` are `null`.
21. A note context of kind `none` has `text: ""` and `start = end = 0`.
22. In `text.json`, control characters (except tab and newline) in the extracted text become spaces, so every
    string in the protocol obeys the same character rule.
23. A reply's `rev` is at least 2 (rev 1 is the note itself).
24. Rounds: a new round starts with empty `decisions` and `check`; `send.next` goes back to `"answer"`;
    `E_PDF_CHANGED` compares against the hash in `text.json`.

## Documents

25. `PROTOCOL.md` is renumbered (1 Folder … 12 Bridge). The vectors cite the new numbers (§9.1, §9.2, §9.3, §6).
26. The bridge table adds `E_UNKNOWN` (unknown command) and `E_INVALID` (bad arguments) for every command.
27. The architecture's examples (a tax return, an Australian tax office, `en-AU`) are replaced by the invented
    Riverbend grant application and `en-US`, in `PROTOCOL.md` and in the `AGENT-INSTRUCTIONS.md` template.

## Fixture

28. `protocol/fixtures/riverbend.heresay/AGENT-INSTRUCTIONS.md` uses the placeholder folder path
    `/Volumes/Example/Grants/riverbend.heresay`.
29. The fixture PDF embeds Lato (SIL OFL 1.1) subsets. The font files are not in the repo; `THIRD_PARTY_NOTICES.md`
    credits them as repository-only.
30. `scripts/make-fixture.mjs` (not in the architecture's file list) rebuilds the fixture and is deterministic: run
    without flags, it reproduces the committed files byte for byte.

## Dependencies

31. `@types/node` 24.19.5 is added (dev only) so `tsc` can check the Node tests and scripts.
32. No JSON Schema validator package: `web/test/lib/schema-lite.ts` checks the keywords our schemas use and throws on
    any other keyword.
33. Playwright stays at 1.66.0. 1.66.1 exists but was released inside the 7-day cooldown.
34. pdfjs-dist pulls in `@napi-rs/canvas` as an optional dependency. It is used only by `make-fixture.mjs` to draw crops
    and is never shipped.
35. The PDF.js `*_nowasm_fallback.js` files for OpenJPEG and JBIG2 are shipped with the wasm decoders (the spike did
    the same): they are part of those decoders and are only used if wasm fails to load.

## Build, app and CI

36. One version source: `package.json` `version`. `HeresayCore/Version.swift` must match (`scripts/check-version.mjs`
    and a Swift test check it), and `bundle-app.sh` writes it into Info.plist.
37. `make check` runs four scripts: `check-lockfile.mjs`, `check-forbidden.sh`, `check-licenses.mjs` (the
    architecture said "licences" without naming a script) and `check-version.mjs`. `check-forbidden.sh` also refuses
    the owner's first name and personal email domains (from the pre-publish checklist), and `Process(` outside
    `Connect/`.
38. `make dmg` and `make sample` are stubs that say "not built yet" and fail.
39. Executables use `@main` types instead of `main.swift`, so the test targets can import them.
40. The content rule list is four rules (`^https?:`, `^wss?:`, `^ftp:`, `^file:`), not one: WebKit's `url-filter` has
    no `|` alternation, and the single rule fails to compile. The app refuses to load the page if the rules fail
    (fail closed), and a Swift test compiles them.
41. Until the self-test exists, the app has `--snapshot <png>`: it waits for `<html data-state>`, writes a PNG with
    `takeSnapshot`, and exits 0 only when the page says `ready`. CI runs it on macOS 26 and 15.
42. `heresay-mcp` is signed with the identifier `io.github.jaspereb.heresay.mcp`.
43. The app bundle does not yet have `Resources/Sample/` (no sample exists yet).
44. CI workflows use workflow-level `permissions: contents: read` (as the W0 brief asked) rather than
    `permissions: {}`. Nothing in them needs more.
45. `playwright.config.ts` reads `PW_CHROME_CHANNEL` so a local run can use an installed Chrome
    (`PW_CHROME_CHANNEL=chrome`) instead of downloading Playwright's browsers. CI leaves it unset.
46. The shared `web/index.html` sets `<link rel="icon" href="data:,">` so neither the app nor the demo asks for a
    favicon that doesn't exist.
