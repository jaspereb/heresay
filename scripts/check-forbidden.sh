#!/bin/bash
# Fails on code and strings that must never be in the repo (ARCHITECTURE §9).
# The patterns are written so that this file doesn't match itself (for example l[e]vit).
set -uo pipefail
cd "$(dirname "$0")/.."
FAIL=0

hit() { # hit <message> <grep output>
  if [ -n "$2" ]; then
    echo "check-forbidden: $1" >&2
    echo "$2" | sed 's/^/  /' >&2
    FAIL=1
  fi
}

# 1. The web UI shows text with textContent only and never evaluates strings.
hit "HTML injection or eval in web/src" \
  "$(grep -rnE '\b(innerHTML|outerHTML|insertAdjacentHTML)\b|document\.write|\beval\(|new Function\b' web/src || true)"

# 2. No networking in the Mac app or helper; Process only in Connect/ (for ditto).
hit "networking code in mac/Sources" \
  "$(grep -rnE '\b(URLSession|NWConnection|CFNetwork)\b' mac/Sources || true)"
hit "Process outside mac/Sources/Heresay/Connect" \
  "$(grep -rnE '\bProcess\(' mac/Sources | grep -v '^mac/Sources/Heresay/Connect/' || true)"

# 2b. The browser app (2.0) holds access to the user's folders, so web/src talks to nothing but its own site, hears
# speech only through host/browser/speech.ts (on this computer, never the cloud), and carries no test hook.
hit "a network API in web/src" \
  "$(grep -rnE '\b(sendBeacon|WebSocket|EventSource|RTCPeerConnection|importScripts)\b' web/src || true)"
hit "a fetch from another site in web/src" \
  "$(grep -rnE 'fetch\([[:space:]]*.?(https?:)?//' web/src || true)"
hit "speech recognition outside web/src/host/browser/speech.ts" \
  "$(grep -rnE '\b(webkit)?SpeechRecognition\b' web/src | grep -v '^web/src/host/browser/speech\.ts:' || true)"
hit "a test hook outside web/src/entry-browser-test.ts" \
  "$(grep -rnE '\b__(test|fsa)\b|\bShim[A-Za-z]*Handle\b' web/src | grep -v '^web/src/entry-browser-test\.ts:' || true)"

# 3. Strings that must not be in any file in the repo (committed or about to be).
FILES=()
while IFS= read -r -d '' f; do [ -f "$f" ] && FILES+=("$f"); done < <(git ls-files -z --cached --others --exclude-standard)
if [ ${#FILES[@]} -eq 0 ]; then echo "check-forbidden: no files found (is this a git checkout?)" >&2; exit 1; fi
scan() { # scan <message> <extended regex> [grep flags]
  hit "$1" "$(grep -naE ${3:-} -- "$2" "${FILES[@]}" 2>/dev/null | cut -c1-200 || true)"
}
scan "a work name" 'l[e]vit' -i
scan "a package mirror" 'codeartifac[t]' -i
scan "the owner's first name (only the jaspereb handle is allowed)" 'j[a]sper([^e]|e[^b]|$)' -i
scan "a personal email address" '@gmai[l]\.' -i
scan "a home folder path" '/U[s]ers/'
scan "a private key" '-----BEGIN [A-Z ]*PRIVAT[E] KEY-----'
scan "an Anthropic key" 'sk-an[t]-[A-Za-z0-9_-]{8,}'
scan "an OpenAI key" 'sk-(pro[j]-)?[A-Za-z0-9]{32,}'
scan "a GitHub token" '(gh[pousr]_[A-Za-z0-9]{30,}|github_pa[t]_[A-Za-z0-9_]{30,})'
scan "an AWS key" 'AKI[A][0-9A-Z]{16}'
scan "a Slack token" 'xox[baprs]-[A-Za-z0-9-]{10,}'
scan "a Google API key" 'AIz[a][0-9A-Za-z_-]{35}'

if [ $FAIL -ne 0 ]; then exit 1; fi
echo "check-forbidden: ok (${#FILES[@]} files)"
