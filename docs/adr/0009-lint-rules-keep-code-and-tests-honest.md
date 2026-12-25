# Lint rules keep code and tests honest (Landmines)

Status: accepted (2026-11-18)

Agents write most of this code, and an agent optimizes for green checks: it narrates a change in comments, pins return types it did not need, replaces a collaborator in a test, sleeps until a race usually goes its way, and raises a time limit. Each of these passes the gate and none of them is true. `@interfere/landmines` is a set of Oxlint rules that fail on these patterns. It is written for Vitest and Jest, and this repository tests with `node:test`, so this record states both what its rules enforce and what the repository wants beyond them. The repository-owned plugin `tools/oxlint/test-honesty/` enforces the part that Landmines cannot see.

## Decision

Every rule of `test-honesty` and every Landmines rule of 0.1.0 is on at `error`, except `landmines/no-fixed-sleep` and `landmines/no-unsignaled-poll` (see Waiting), for `src/`, `test/`, `scripts/` and `tools/`, with no allow-lists. The existing findings are fixed, not grandfathered. The pre-commit hook lints the whole tree, so during the cleanup each area turns the rules on in an `overrides` entry in the commit that cleans it; when every area is clean the entries merge into the top-level `rules`.

### Comments

- Enforced by `landmines/no-comments` with `publicApi: []`: a comment may be a functional directive (`oxlint-disable`, `@ts-expect-error`, `oxfmt-ignore`, a licence header, a shebang) or a single-line `// WARNING:` comment. Nothing imports this package's modules (Pi loads `src/index.ts`, and `package.json` declares no `exports`), so no file is public API and no TSDoc stays.
- Beyond the rule: a reason that a reader needs moves into a better name first, into one line of the nearest `AGENTS.md` second, and into a `// WARNING:` only for a dangerous footgun that recurs. Rationale for a change goes into its commit message. An `oxlint-disable` directive never silences a Landmines or `test-honesty` rule; a directive for another rule keeps its reason after ` -- ` on the same line.

### Return types

- Enforced by `landmines/no-explicit-return-types`: an implementation has no return type annotation, except a type predicate or `never`.
- Beyond the rule: where the shape of a result is a contract (a Pi tool result, a stored record, a message on the wire), pin it at the return site with `satisfies` or with a typed variable, so the contract still fails the typecheck when it drifts.

### Test layout

- Enforced by `landmines/colocated-tests` and `landmines/test-file-names`: a test whose subject is one source directory lives in a `test/` folder inside it (`src/jobs/test/background-jobs.test.ts` for `src/jobs/background-jobs.ts`). A test helper or fixture file is named `<subject>.test-utils.ts` or `<subject>.fixture.ts`.
- Beyond the rules: shared fixtures stay in the top-level `test/support/`, and a suite whose subject spans several source directories stays in the top-level `test/`, mirroring the source layout. The file-size limit for tests (1000 lines) applies to every test file, wherever it lives. A test under `src/worktree/` is not part of the pi-free zone.

### Test doubles

- Enforced by `landmines/no-test-doubles` (Vitest, Jest and global replacements) and `test-honesty/no-replaced-dependencies` (`node:test` mocks and direct replacements): a test does not replace a global, a module, a prototype, or a method of `process`, `console` or `globalThis`. That covers `mock.method(target, name, implementation)`, `mock.module`, assignments and `Object.defineProperty` on those targets.
- Allowed: a fake passed in through the code's own dependency parameters; `mock.fn()` to make such a fake; a spy that only observes (`mock.method(target, name)` with no implementation); the fake clock `mock.timers`; a real local server on port 0 instead of a replaced `fetch`.
- A dependency parameter added for a test is optional, defaults to the behavior before it existed, cannot be reached from configuration or a frontmatter field, and its test was seen to fail once with the parameter broken on purpose.
- `process.env`, `process.argv` and `process.exitCode` are the process's input and exit status, not replaced code, and a test may set them.
- Not detectable by either rule: patching a method on one object instance (`Object.defineProperty(sessionManager, "getSessionId", …)`). Review catches it.

### Waiting

- Enforced by `test-honesty/no-fixed-sleep-anywhere` (every function in test code: helpers, fixtures, fake servers): no fixed sleep decides the order of events, whether it is awaited or returned (`() => delay(10)`, `return sleep(ms)`), and also through a same-file helper whose returned value is a sleep. A test awaits the operation, or a promise that the event's handler resolves.
- `landmines/no-fixed-sleep` is off: it reports a sleep in a test or hook body even inside a deadline-bounded loop, which is the allowed poll below, and this policy forbids silencing a Landmines rule. The repository rule reports every `node:test` form it detects outside such a loop (pinned by `test/tooling/test-honesty.test.ts`). It does not report the Playwright waits (`waitForTimeout`, `networkidle`) that the upstream rule reports since 0.3; this repository has no Playwright.
- A test file may not export a sleep helper: the rule sees sleeps only through helpers defined in the same file.
- Allowed: a bounded poll of a condition that has no event, such as a process in another process group that has gone, or a file that another process writes. The poll sleeps inside a loop that re-checks the condition and fails at a deadline.
- `landmines/no-unsignaled-poll` is off for the same reason: since 0.3 it reports every test loop that waits until a clock deadline, which is the allowed poll below. Its other half (`expect.poll`, `vi.waitFor`, `vi.waitUntil`) is Vitest only.
- `landmines/strict-msw` has no findings here (no MSW) and stays on as a guard.

### Time limits

- Enforced by `landmines/no-flake-masking` (`it`, `test`, `describe`) and `test-honesty/no-test-time-limits` (`t.test` subtests and hooks): no per-test, per-suite or per-hook time limit.
- One global `--test-timeout` in `npm test` and `npm run test:fast` is the only limit. `node:test` has no limit by default, so without it a hung test blocks the run with no name. Its value is set well above the slowest test of a full run (see Consequences). A test that reaches it is hung or too slow; the fix is in the test, not in the value.

### Other rules

- `landmines/package-exports` has no findings (no `exports` field) and stays on.

### Rules added in Landmines 0.3

- On at `error`, as guards with no findings: `declared-test-inputs`, `no-clipboard-read-text`, `no-cold-import-in-test`, `no-conditional-expect`, `no-elapsed-time-bound`, `no-github-scripts`, `no-inline-hex-encoding`, `no-parameter-branch`, `no-project-max-workers`, `no-self-container-query`, `no-shared-signal`, `no-stale-render-assertion` and `no-styling-class-assertion`. `no-conditional-expect`, `no-elapsed-time-bound` and `no-parameter-branch` see only `expect`, not `node:assert`.
- On at `error`, findings fixed: `no-silent-catch` (outside test files) and `no-imported-mutation` (test, fixture and test-utils files).
- Off, because they contradict this repository's layout or need a cleanup that the upgrade did not decide: `padding-between-statements` (`anti-slop/require-readable-spacing` owns blank lines), `no-cold-start-in-test` and `test-dir-only-cross-functional` (suites start real processes in the test body, and `test/` holds suites that span areas), `no-scripts-directory` and `package-scripts` (the live scripts live in `scripts/`, each with a `test:*` script), and the size rules `max-file-lines`, `max-exports-per-module`, `max-files-per-directory` and `no-prefix-cluster` (`npm run size` owns file size).

## Considered options

- Exact-count allow-lists to ratchet down the existing findings. Rejected: only four of the ten rules accept them, and the two large rules (comments, return types) do not, so a ratchet would cover the small part only.
- Per-test time limits, which in `node:test` lower an infinite limit rather than raise one. Rejected: each value is a guess about one test's duration, and under load the reaction to a failure is to raise it. One global hang guard far above normal durations does the useful part.
- TSDoc on exported symbols (the rule's default). Rejected: nothing is published, so exported symbols are internal.
- Keeping every test in the top-level `test/` tree. Rejected by turning `colocated-tests` on: a test that has one subject directory lives with it.

## Consequences

- No rule has an autofix. A new comment, return type, replaced dependency or sleep fails the pre-commit hook (`npm run lint`) at once.
- The global `--test-timeout` is 300000 ms (5 min). In the full run of 2026-11-18 before this change (3,652 tests, all passed, 191 s on a loaded 16-core machine) the slowest test or suite took 73 s ("resuming a worktree child"), so the limit is about four times that.
- Lint takes longer: about 4.5 s before, about 6.3 s with Landmines on a loaded 16-core machine (`hyperfine`, 6 runs). Most of the added time is the JS plugins; `colocated-tests` resolves imports and costs about 0.3 s.
- Landmines brings its own `@oxlint/plugins` and `zod`, pinned exactly at `0.3.1`. An Oxlint major update must check that the plugin still loads.
