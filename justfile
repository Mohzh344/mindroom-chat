# Every recipe expects the `nix develop` shell (Node 24, npm, Chromium, Python 3, just).

default:
    @just --list

# Install the locked dependencies.
install:
    npm ci

# Type-check the app sources (config/tsconfig.app.json: src without tests) with the stricter flags of config/tsconfig.strict.json, which it extends. The gate `just check` uses; must report 0 errors.
typecheck:
    npx tsc --noEmit -p config/tsconfig.app.json

# Type-check everything, tests and e2e included, with the stricter flags of config/tsconfig.strict.json (unused names, implicit returns, unchecked index access, ...); must report 0 errors.
strict:
    npx tsc --noEmit -p config/tsconfig.strict.json

# Run the unit tests. On NixOS, scripts/with-fhs-bin.sh adds the /bin/bash and /usr/bin tools that tests of the iOS CI scripts expect.
test *args:
    bash scripts/with-fhs-bin.sh npx vitest run {{args}}

# Lint with ESLint (rules: eslint.config.mjs): src, e2e, scripts and the config files (package.json "lint" names them). TypeScript also gets type-aware rules (floating and misused promises, `await` of non-promises, exhaustive switches, needless assertions, enum comparisons) with the types of config/tsconfig.strict.json. Every file takes `PopOut` and `TooltipProvider` from src/app/ui/directional.tsx rather than folds (that module and the glass adapter excepted), and every TypeScript file of src but the tests writes styles with logical sides (`paddingInlineStart`, `insetInlineEnd`, `textAlign: 'start'`, no four-part `margin` or `padding`) so they mirror in right-to-left languages; a side that must stay physical takes a disable comment with its reason (safe-area insets are allowed).
lint:
    npm run lint

# Format the files you changed with Prettier (3).
format *paths:
    npx prettier --write {{paths}}

# Vite dev server on http://127.0.0.1:4200 (extra arguments go to Vite, for example --host).
dev *args:
    npx vite {{args}}

# Build the bundled web app and the Electron desktop shell (npm run build:desktop).
build-desktop:
    npm run build:desktop

# Launch the Electron desktop shell against dist/ (run build-desktop first).
desktop:
    npm run desktop

# Run the Electron desktop shell Playwright specs (playwright.electron.config.ts).
e2e-desktop *args:
    npm run e2e:desktop -- {{args}}

# Production build into dist/; docs/deployment.md "Build" lists what it holds. The npm dependencies' THIRD_PARTY_NOTICES.txt in public/licenses/ comes from scripts/third-party-notices.mjs. While MINDROOM_CLIENT_PLUGINS is unset, it builds in the client plugins bundled-plugins.txt pins (scripts/build.sh, which `npm run build:ios` runs too, so the iOS and Mac apps ship them); `MINDROOM_CLIENT_PLUGINS= just build` builds none.
build:
    scripts/build.sh

# Cut a release by hand: tag GitHub main (or the commit of main you name) with the next calendar version vYYYY.M.N and publish its GitHub release, with notes from the commits since the last release; the release event then publishes its container image (.github/workflows/image.yml) and its Mac DMG (.github/workflows/desktop.yml). Shows the plan and asks before it creates anything; --dry-run only shows it, --yes does not ask. Needs `gh` signed in with write access. docs/ios-release.md describes the scheme; .github/workflows/release.yml does the same after CI while package.json says "autoRelease": true.
release *args:
    git fetch --quiet --tags https://github.com/mindroom-ai/mindroom-chat.git
    git fetch --quiet https://github.com/mindroom-ai/mindroom-chat.git main
    node scripts/calver.mjs release --main FETCH_HEAD {{args}}

# What a first visit downloads before the app runs, the largest chunks, and the size budget (scripts/perf/bundle-budget.json) of a build (default dist/). A build made with `npx vite build --manifest` also lists every chunk with its style sheets by source module, sorted by name, so that list diffs line by line between two builds. `--sources` attributes the initial bytes to packages; build with `npx vite build --sourcemap` for it.
bundle-report dist="dist" *args:
    node scripts/perf/bundle-report.mjs {{dist}} --budget scripts/perf/bundle-budget.json {{args}}

# The full local check. CI (.github/workflows/ci.yml) runs typecheck, strict, lint, test, the production build with the bundle size budget (scripts/perf/bundle-budget.json) and a smoke subset of the e2e specs on every push to main and every pull request.
check: typecheck strict lint test script-tests license-check

# Fail when an installed package has a license outside the allowlist (also runs the script's own tests).
license-check:
    node --test scripts/license-check.test.mjs
    node scripts/license-check.mjs node_modules

# Start the disposable Tuwunel test homeserver (server name matrix.localhost) on http://127.0.0.1:28008 and wait until it is healthy.
hs-up:
    docker compose -f e2e/docker-compose.yaml up -d --wait

# Stop the test homeserver and delete its data.
hs-down:
    docker compose -f e2e/docker-compose.yaml down --volumes --remove-orphans

# Run Playwright (Chromium from CHROMIUM_PATH) against the dev server on port 4200, which Playwright starts when nothing listens there. Pass a spec path or any Playwright option, for example `just e2e --list`. Run `just hs-up` first for specs that need the homeserver.
e2e *args:
    #!/usr/bin/env bash
    set -euo pipefail
    # Some specs launch their own browser from this variable.
    if [ -z "${PLAYWRIGHT_CHROMIUM_EXECUTABLE:-}" ] && [ -n "${CHROMIUM_PATH:-}" ]; then
      export PLAYWRIGHT_CHROMIUM_EXECUTABLE="$CHROMIUM_PATH"
    fi
    exec npx playwright test {{args}}

# Run a command on e2e slot N (homeserver port 28100+N, app port 4300+N; `just e2e-slot N down` stops it). Options before the command: --snapshot[=<rev>] runs it in a clean copy of a commit (default HEAD) with an empty homeserver; --preview serves that commit's production build; --fresh starts the slot's homeserver empty and deletes it at the end; --rtc starts the slot's call service (scripts/e2e-rtc.sh) for the call specs. The script's header describes each option. Example: `just e2e-slot 3 --preview npx playwright test e2e/threads/pinned-threads.live.spec.ts`.
e2e-slot slot *args:
    bash scripts/e2e-slot.sh {{slot}} {{args}}

# Start (`up`, which prints its state as JSON), stop (`down`), show (`status`) or count the model calls and tokens of (`usage`) slot N's (0-99) MindRoom backend for the e2e/<domain>/agent-*.spec.ts specs, which start it themselves. The docstring of scripts/agent-stack/stack.py describes its options, ports, environment variables and exit codes. Example: `just agent-stack 16 up`.
agent-stack slot *args:
    python3 scripts/agent-stack/stack.py {{slot}} {{args}}

# Run the e2e suite (or the given specs) against one commit, each spec file in its own `e2e-slot --preview` run (the call specs with --rtc), spread over slots; writes one TSV row per spec, with tests skipped for a missing service in their own column. Example: `just e2e-suite --slots 25-28 --out results.tsv`.
e2e-suite *args:
    bash scripts/e2e-suite.sh {{args}}

# Tests of the e2e tooling, the notices generator, the bundled plugin list, the bundle report, the iOS test fixture generators and the real-work perf load (scripts/e2e-results-tsv.test.mjs, scripts/third-party-notices.test.mjs, scripts/bundled-plugins.test.mjs, scripts/ios-routing-test-routes.test.mjs, scripts/ios-canvas-test-fixtures.test.mjs, scripts/perf/bundle-report.test.mjs, scripts/perf/real-work/compare.test.mjs and scripts/perf/replay/replay.test.mjs with Node's test runner, scripts/test_matrix_http.py, scripts/reference/test_seed.py, scripts/agent-stack/test_stack.py, scripts/test_e2e_plugin_dirs.py, scripts/watch/test_check_sdk_licenses.py and scripts/perf/real-work/test_driver.py with unittest).
script-tests:
    node --test scripts/bump-desktop-helper-pin.test.mjs scripts/e2e-results-tsv.test.mjs scripts/third-party-notices.test.mjs scripts/bundled-plugins.test.mjs scripts/ios-routing-test-routes.test.mjs scripts/ios-canvas-test-fixtures.test.mjs scripts/perf/bundle-report.test.mjs scripts/perf/real-work/compare.test.mjs scripts/perf/replay/replay.test.mjs
    python3 -m unittest scripts/test_matrix_http.py scripts/reference/test_seed.py scripts/agent-stack/test_stack.py scripts/test_e2e_plugin_dirs.py scripts/watch/test_check_sdk_licenses.py scripts/perf/real-work/test_driver.py

# Build the watch app's Rust SDK (matrix-sdk-ffi) into ios/Watch/MatrixRustSDK/ on a Mac with rustup; `--fetch` downloads the published build instead. Options: the scripts/watch/build-sdk.sh header.
watch-sdk *args:
    bash scripts/watch/build-sdk.sh {{args}}

# Unit tests of the watch app's pure Swift package (ios/Watch/MindRoomWatchKit: MindRoom's event formats, the WatchConnectivity messages, plain text, waveform); macOS with Xcode only.
watch-kit-test:
    swift test --package-path ios/Watch/MindRoomWatchKit

# UI and performance regressions on a watchOS simulator (macOS with Xcode and the xcodeproj gem).
watch-ui-test *args:
    python3 scripts/watch/ui_test.py {{args}}
