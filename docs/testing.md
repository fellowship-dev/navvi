# Tests and CI

The `test` job in `.github/workflows/ci.yml` is the current TypeScript compiler suite, not the archived v2 implementation. It installs dependencies, checks actor image pins, installs Chromium, typechecks, runs `npm test`, then builds the package and copies browser assets.

- `tests/mcp.test.ts` starts `navvi mcp` and talks to it with a real MCP client. It asserts the exact tool list, reads made-up pages served from the test file, follows a link, and asks for an origin that was not granted; a second local server stands for that origin and must receive no request, whether the request comes from the address, a link, a redirect, a frame, an image, a `fetch`, a WebSocket or a service worker. It runs with the browser `NAVVI_BROWSER` names, so the `test` job covers Chromium (agent-browser) and the `mcp` job runs it with both browsers on Linux and macOS. Pages whose outcome could depend on timing (a `fetch` as the page loads or right after, and a refresh, a script or a form that sends the tab to another origin) are read five times each, from a new browser, and must give the same outcome every time. With Camoufox it also reads a page that sends the tab to a redirect, and one that sends it to a page that finishes loading two seconds later. `tests/mcp.test.ts` tests the gateway and the outcome rules without a browser too. `tests/launch-proxy-only.test.ts` checks without a browser that a proxy-only Camoufox, and no other, starts without the ad blocker Camoufox bundles.
- `NAVVI_BROWSER=chromium` selects the browser installed on the Linux runner; the local product defaults to Camoufox. It is configuration, not an API key.
- GitHub Actions already sets `CI=true`. Postinstall uses that to skip downloading Camoufox. The redundant explicit `CI: "1"` was removed.
- Offline tests use local fixture pages and recorded chooser answers. They exercise compile, navigation, replay, healing, cache, CLI, secrets and billing behavior; they do not measure live Jev or Haiku quality/latency.
- `tests/make.test.ts` drives `navvi make`, the driver, end to end against four synthetic product pages (`tests/fixtures/make/`) with a scripted chooser standing in for the one model call the whole pipeline makes (turning the brief into a spec) and a fixture page driver standing in for the browser — no live model, no live browser. It asserts three things a mock that answers everything cannot: that the first run opens no browser at all, that a stage which did not run and a stage that ran and found nothing print different stderr blocks, and that hand-editing a written artifact (`reconcile.json`) and re-running recompiles only the stages downstream of that file.
- `npm run test:live` sets `NAVVI_LIVE=1` and exercises Python.org with configured provider keys. It is an intentional opt-in network test and is not part of ordinary CI.
- `tsconfig.json` excludes `tests/` and vitest only strips test types, so neither `npm run typecheck` nor `npm test` reads a type error in a test file. `npm run typecheck:tests` (`tsconfig.test.json`, extending the base at the same strictness, over `tests/`, `src/`, `bin/`, `tools/` and `scripts/`) is what checks them. CI runs it as its own step; five type errors had accumulated in `tests/` before it existed.
- `npm run build` compiles `src/` and `bin/` only. `files` ships all of `dist`, so anything else compiled is published: the measurement harness and two dev scripts imported `tests/server.ts`, and `dist/tests/server.js` was on npm until the harness moved to `tools/` and `scripts/` left the build. Repo tooling is run with `tsx` and typechecked by the test lane, never compiled.
- `vitest.config.ts` bounds the workers because twelve test files drive a real browser. `tests/measure.test.ts` used to run all nine measurement scenarios in one 300-second `beforeAll`; it now checks the harness against stub scenarios and keeps a real browser run only for the three goal-driven first crawls no other test performs. `npm run measure` is still the nine.
- That file's `F3-category` failure was blamed on worker contention for weeks and was not contention. It fails alone, on an idle machine, in the same 2.9 s as a passing run: 2 of 25 solo runs on 2026-09-23, and cutting the file from nine scenarios to three (four times faster) did not change the rate. Isolating the file into its own Vitest group did not either — two of five full runs still failed with it isolated.
- The cause was a real defect in `controls()` (`src/browser/snapshot.inject.js`), not in the test. It decided `clickable` for a control by hit testing a single point — the element's centre — and that answer is a function of viewport **height** in two ways. A 28 px job-title anchor straddling the fold is inside the viewport, so it was ranked as on-screen and never re-tested with a scroll, while its centre sat below `innerHeight` and the one hit test it got refused it: a 14 px band per row, one band every ~102 px, and 1112–1125 dropped `jobs/109`. Separately, during the scroll pass a centre point can land in the last sub-pixel row — y = 822.71875 against a height of 823 — which passes `y < innerHeight` but makes `elementFromPoint` return null, because it rounds to a pixel row outside the viewport. Measured through `getControls` itself over the 651 heights from 600 to 1250, **106 (16.3%) offered a shorter list** than the other 545, and every difference was a dropped link, never a reorder. **A link a person can click was not offered to the chooser at all, at one window height in six** — loud in a replay, silent in a real run.
- What randomises it in tests is Crawlee's fingerprint injection, which is on for Chromium and gives every browser launch a different viewport (1366×768 to 3440×1440 over twenty launches). A recorded answer is an index into the options a question offered and the recording states the options it answered (`src/chooser/recorded.ts`), so replaying it against a randomly sized window is not a reproducible test. `tests/navigate.test.ts` pins the same 33-option list from the same page in seven recordings and has never flaked, because it drives raw Playwright at its fixed 1280×720 default.
- So the measurement harness pins that same viewport: `deps()` in `tools/measure/scenarios.ts` sets 1280×720 through the `onPage` hook, which makes the replay reproducible and says out loud what `navigate.test.ts` gets by accident. `F3-category` then passed 40 of 40 solo runs. That pinned the measurement and did not fix the hit test.
- **Fixed 2026-09-23.** `hitTest` is geometry-first: `pixelSpan` computes the whole pixel coordinates an element actually owns inside the viewport — `elementFromPoint` rounds to a pixel, so the fractional sliver an element straddling the fold leaves is not hit-testable at all, and asking anyway is what returned null — and a cross of five points across that span is accepted when it hits the element or a descendant. An element with no hit-testable pixel is clickable unless an overlay is pinned over the whole viewport it would be scrolled into, which `viewportShield()` answers once per call. **`scrollIntoView` is gone**, and with it the `window.scrollTo` restore: the scroll was itself the second family, and mutating scroll position mid-snapshot fires scroll events into lazy-loading and IntersectionObserver while the restore is unreliable under `scroll-behavior: smooth`. The sweep now finds **one list at all 651 heights**, and `tests/snapshot.test.ts` holds that sweep so the bug cannot come back unmeasured.
- A failed measurement row is `{ correct: 0, expected: <every cell> }` whether the scenario threw, ended blocked, or crawled a page and found nothing — three different causes behind one number, and `log: () => undefined` discarded the sentence that tells them apart. `tests/measure.test.ts` now keeps the harness's log line per scenario and passes it as the message of the expectation about that scenario, so a failure names its own cause.
- `tests/storage-guard.ts` compares repository storage against its starting state so test runs cannot silently leave local browser/profile data behind.
- The separate `push-actor` job depends on the test job and checks for `APIFY_TOKEN`; it pushes an Apify beta only when that secret exists. It is owned by the parallel Apify work. There is no npm publication job; npm releases are manual.

Local equivalent of the CI test lane:

```sh
NAVVI_SKIP_BROWSER_DOWNLOAD=1 npm ci
npx playwright install chromium
node scripts/check-image-pins.mjs
npm run typecheck
npm run typecheck:tests
NAVVI_BROWSER=chromium npm test
npm run build
```

A passing offline suite is not proof of a real-site result. Keep live compile/replay rows, model usage and correctness checks as separate release evidence.

- `tests/acceptance.test.ts` failed about one full-suite run in three and passed
  alone. A heal question's options are ordered by `rankHealCandidates`, which
  scores a candidate whose value equals an earlier sample, so the order — and
  therefore what a recorded index means — is a function of the page.
  `tests/recorded/heal/pharmacy` was recorded on one product page and the demo
  rested on an unwritten invariant that that page takes the heal first; at
  `maxConcurrency: 2` that is a race with the one product carrying two price
  spans. **Fixed 2026-09-23** by routing the heal batch to the recording made on
  the page it is healing (`HEAL_FIXTURE_BY_PAGE` in `scripts/demo.ts`), the way
  the out-of-stock price fixture already was. A batch from a page nobody
  recorded is now refused by name instead of answered from another page's
  recording. The flake needs full-suite ambient load, so a repeat count in
  isolation cannot measure it in either direction — the evidence is a
  deterministic three-way reproduction in that file, not a pass count.
