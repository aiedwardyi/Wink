# Contributing to Wink

Issues and pull requests are welcome. This file covers the dev setup, what a change is expected to meet, and what makes a PR easy to merge.

## Dev setup

Windows 10 / 11 x64 is the release platform. The server and the test suite are portable Node; CI runs on Windows.

Requirements: Node.js 24+, pnpm 10.33, and at least one engine CLI signed in (see the README).

```powershell
git clone https://github.com/aiedwardyi/Wink.git
cd Wink
pnpm install --frozen-lockfile

pnpm dev:server       # harness server on 127.0.0.1:8799
pnpm dev              # browser UI on http://127.0.0.1:5199
pnpm dev:desktop      # Electron shell (keeps server and Vite running)

pnpm typecheck        # app + server
pnpm build            # what CI builds
pnpm test             # vitest + grouped node tests (CI also runs relay/)
pnpm test:fragile     # chat switching regressions and behavior to preserve
pnpm check:electron   # syntax-check the plain JS Electron entry points
pnpm package:win      # installer in release/
```

`pnpm dev:desktop` stages the pinned Cloudflare Tunnel connector before Electron starts.

## Tests

[CI](.github/workflows/ci.yml) runs these checks after `pnpm install --frozen-lockfile` on Windows.

- **Types and source checks** run `pnpm typecheck`, `pnpm check:glyphs`, `pnpm check:ko-keys`, `pnpm check:fixture-dates`, `pnpm check:test-sleeps`, `pnpm check:gemini-links`, `node scripts/check-test-profile-paths.mjs`, `pnpm check:ui-kit` and `pnpm check:dead-code`.
- **Build and desktop checks** run `pnpm build`, `pnpm check:electron`, `node scripts/check-skin-contrast.mjs` and `pnpm broker:test`.
- **Pull requests** also run `node scripts/check-real-fixtures.mjs "$env:PR_BASE_SHA"`. Changes to window, chat or release files can trigger a [packaged chat check](.github/workflows/ci.yml#L61-L77).
- **Node tests** run `pnpm test:updater`, `pnpm test:desktop-viewer`, `pnpm test:package-link`, `pnpm test:open-file`, `pnpm test:server-boot-probe`, `pnpm test:packaged-server`, `pnpm test:terminal`, `pnpm test:model-watch` and `pnpm test:chat`.

CI splits Vitest across eight Windows jobs and runs selected Linux and POSIX tests on Ubuntu. The relay checks below also run on Ubuntu.

Full Oxlint (`pnpm lint`) has an existing backlog of findings and isn't part of CI yet.

Three layers:

- **vitest**: `*.test.ts` and `*.test.mjs` under `server/`, `src/`, `shared/`, `electron/`, `companion/`, `scripts/` and `site/`. Files run one at a time; each test has a 20 s ceiling. `server/testing/setup.ts` points `HOME` at a throwaway directory, so tests never touch your real `~/.orbit`.
- **node:test**: `electron/*.node-test.mjs`, run with `node --test --require=./scripts/node-test-windows.cjs <file>`. `pnpm test:terminal`, `pnpm test:updater` and the other `test:*` scripts in `package.json` group them. Keep the preload on direct runs. It prevents a terminal window per test file when the Windows runner has no console.
- **relay**: `relay/` has its own lockfile and suite. Run `pnpm check` and `pnpm test` from that directory.

`pnpm test` runs vitest behind `scripts/test-floor.mjs`, which fails the run when fewer tests register than a fixed floor. That catches a config or glob change that drops a large part of the suite, not one missing file.

On Windows, use the wrapper below for targeted Vitest runs. It loads the guard before Vite checks mapped drives, which happens before the project config loads.

Some suites boot the real server: `server/index.test.ts` and the others that import `server/index.ts`. They are the slow part of the suite. To run only the files you touched:

```powershell
node scripts/test-floor.mjs server/foo.test.ts src/lib/bar.test.ts
node --test --require=./scripts/node-test-windows.cjs electron/foo.node-test.mjs
```

New server behavior comes with a test. Driver changes keep the contract tests in `server/drivers/*.test.ts` green.

To prove a UI feature or fix on desktop and phone the way a user drives it, use the verify-wink skill (`.claude/skills/verify-wink/SKILL.md`) instead of a one-off kit.

Use the [feature map](docs/feature-map.md) to reach a screen in tests or QA.

## House rules

- **Spawn with argv, never a shell string.** No `shell: true`, no `cmd.exe` string building. Model names, personas and MCP config travel through argv. On Windows, resolve `.cmd` shims to their JS entry and spawn `process.execPath`.
- **Secrets are write-only.** Keys go in through the API and come back as `configured` booleans. Never log a key or echo it in a response, an event or argv.
- **Platform-specific code is gated.** `server/` stays portable Node. Native code that needs Windows, macOS or Linux lives behind a `process.platform` check. Renderer code reads the desktop capability contract (`useDesktopCapabilities`), never the OS: screen preview, dictation and local control are separate capabilities.
- **MCP tool schemas stay flat.** Each engine converts a tool's `inputSchema` for its model and drops what it can't map. No `oneOf`, `anyOf`, `allOf`, `const` or `format`; put per-variant rules in `description`s and guard the shape with a schema test, like `server/drivers/agents-proxy.test.ts`.
- **Match the altitude.** Plain Node on the server, one store, one event bus. No new runtime dependency where thirty lines will do. A new dependency needs a reason in the PR.
- **Fix the cause, then make it impossible.** No timer, retry or comment that patches around a bug. A mistake that can recur gets a check that fails on it: an anti-slop lint rule (`tools/oxlint/anti-slop`) whose message names the right fix, a type, or a test. A prose rule is the last resort.
- **One concern per PR.** Big changes start with an issue that agrees on the approach.
- **Commits:** `type: half-sentence`, with `feat`, `fix`, `docs`, `test`, `chore`, `refactor`, `perf` or `ci`. No body unless it says something the diff can't.
- **Prose and comments:** terse plain English, like the README. Plain dashes, no em dashes.
- **Comments are rare and short.** Write one only where the code surprises: a footgun or a non-obvious why. Half a sentence to one short sentence; a doc comment gets one line, a second only for a real gotcha. Never narrate the next line or restate the signature. PR numbers and who asked for a change go in the commit, not the comment. No per-test doc comments; the name says it.
- **One voice.** Read a nearby file first and match its naming, structure and terseness. Fix old comments in code you're already changing, nowhere else; a whole-file cleanup gets its own PR.

## Before you open the PR

The pull request template asks for these:

- [ ] `pnpm typecheck` and `pnpm test` pass locally
- [ ] Server behavior changes come with tests
- [ ] No `dist-server/` edits (it's build output)
- [ ] Platform-specific code is gated; no `shell: true` or cmd.exe string-building
- [ ] No secrets in logs, responses, events or argv
- [ ] UI changes include before/after screenshots

## License

By contributing you agree your contributions are licensed under the [Apache License, Version 2.0](LICENSE), the same as the project.
