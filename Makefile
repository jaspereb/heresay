# Heresay build. Needs Node 24+, Xcode 26.2 (Swift 6.2), and rsvg-convert for the app icon (brew install librsvg).
.PHONY: setup web site app dmg sample serve test e2e check clean

BIN := node_modules/.bin

setup:            ## install the pinned npm packages without running their install scripts
	npm ci --ignore-scripts

web:              ## dist/web (the app's UI) and dist/site/demo
	node scripts/build-web.mjs

site:             ## web, plus the rest of the GitHub Pages site in dist/site
	node scripts/build-web.mjs --site

app: web          ## dist/Heresay.app: universal, hardened runtime, ad-hoc signed (or SIGN_ID)
	scripts/bundle-app.sh

dmg: app          ## dist/Heresay.dmg, dist/Heresay-mac.zip and dist/SHA256SUMS.txt (needs a universal app)
	scripts/make-dmg.sh

sample:           ## print the sample PDFs from samples/riverbend/*.html and rebuild the demo's data (needs Playwright's Chromium)
	node scripts/make-sample.mjs --print

serve: site       ## serve dist/site at http://127.0.0.1:$${PORT:-4173}/
	node scripts/serve.mjs

test:             ## type-check, web unit tests, Swift tests
	$(BIN)/tsc --noEmit -p .
	node --test "web/test/**/*.test.ts"
	cd mac && swift test

e2e: site         ## Playwright: the interface, then the demo and site (first: npx playwright install chromium webkit)
	$(BIN)/playwright test
	$(BIN)/playwright test -c web/test/demo

check:            ## lockfile, forbidden code and strings, licences, version
	node scripts/check-lockfile.mjs
	scripts/check-forbidden.sh
	node scripts/check-licenses.mjs
	node scripts/check-version.mjs

clean:            ## remove build output
	rm -rf dist mac/.build test-results playwright-report
