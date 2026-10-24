# AGENTS.md

Read `README.md` before doing anything. It documents the model, frontmatter, placement policies, and env vars this package exposes.

## Package facts

- This is a Pi package extension. Extension entrypoint is `src/index.ts`.
- Tests run on plain `node --test` (see `package.json` scripts). `npm test` and `bun test` both work.
- When adding a module-level `require`, `createRequire`, or eager load in the startup graph (`src/index.ts` imports): Pi loads this package through jiti, and native resolution bypasses Pi's bundled `typebox`/pi-ai/pi-tui, so it loads a second copy (hundreds of ms per start). Use static imports, `lazyTypeboxSchemas` in `src/tools/optional-dependency.ts`, or load on first use. Measure with `hyperfine -N 'pi -ne --offline --no-mcp --help' 'pi -ne --offline --no-mcp -e src/index.ts --help'`. On a loaded machine wall time is noise; add `--export-json` and compare the median `instructions` per run.
- Static checks (`tsc`, Oxlint with `oxlint-tsgolint`, Oxfmt, Fallow) run through `package.json` scripts. Oxlint, `@oxlint/plugins`, `oxlint-tsgolint`, Oxfmt, and Fallow are exact-pinned dev dependencies; `typescript` uses a caret range. TypeScript 7 ships no JavaScript API, so tools and scripts cannot `import "typescript"`. `bun.lock` is authoritative; `package-lock.json` is ignored.
- When validating Pi compatibility, align `@earendil-works/pi-*` devDependencies and `bun.lock` with the release under test; peer ranges alone do not test that release.

## Portability

- This package is used and developed on Linux (any distribution) and macOS. Every change (runtime code, tests, scripts, tooling, docs) must work the same on both, with no per-machine setup.
- Choose mechanisms that behave the same everywhere: Node built-ins, documented tool interfaces, and runtime detection of what is available (see `src/mux/runtime-probe.ts`) instead of assumptions about one machine.
- When the platforms really differ, handle each one on purpose at one boundary, and check both paths.
- Ask the user before you choose a solution that works on only one platform, behaves differently between them, or adds a system requirement. Present the portable alternative and what it costs.

## Project structure contract

Keep the repository organized by ownership. Do not recreate a catch-all `src/subagents/` or generic `test/parts/` directory.

Source layout:

- `src/subagents.ts` is extension wiring only: event hooks, tool registration, and thin glue.
- `src/agents/` owns agent definitions, catalog messaging, and titles.
- `src/launch/` owns child launch preparation, launch policy, child command construction, resume args, prompt artifacts, runtime path resolution, and session seeding.
- `src/runtime/` owns running state, wait/join, shutdown, background/interactive watchers, result routing, and widgets.
- `src/session/` owns JSONL session helpers and trimmed fork-session logic.
- `src/tools/` owns Pi tool/command implementations and tool policy.
- `src/mux/` owns multiplexer internals; `src/mux.ts` is the public barrel.
- `src/worktree/` owns child worktrees: the Git runner, paths and names, the launch snapshot, records and the claim, create, `.worktreeinclude` copies, capture, the handoff block, the guard matcher, and the leftover sweep. It must load in the detached verifier supervisor, so it imports no Pi package, directly or through another `src/` module; share a Pi-free one-liner through a leaf module such as `src/agents/config-dir.ts`. The Pi-facing halves live with their owners: `src/launch/worktree-launch.ts`, `src/runtime/worktree-*.ts`, `src/tools/worktree-child*.ts`, `src/session/worktree-sidecar.ts`.
- `src/artifact-storage.ts` owns artifact storage roots/paths. `src/launch/prompt-artifacts.ts` owns writing launch prompt/task artifact files. Do not blur these names.
- `src/types.ts` is shared runtime type surface only; do not turn it into a junk drawer.

Test layout:

- Use `test/`, not `tests/`; `node --test` scripts already target `test/`.
- Mirror source ownership in tests. Each domain suite must be loaded by an `await import(...)` line in `test/test.ts`, or `npm test` will not run it. Importing a suite registers its tests. Register tests with `void it(...)`, `void describe(...)`, or `void test(...)`: node:test returns a Promise that the runner tracks itself, so callers do not await top-level registrations. Await `t.test(...)` subtests inside a test body.
- `test/support/` is split by ownership; do not recreate a fat `test/support.ts`. Check the current files with `ls` rather than assuming.
- Never name split files `part-*`, `chunk-*`, or similar. File names must describe the behavior/domain they test.

## File size and split rules

- Source files should stay under ~600 LOC. If a source file approaches that, split by ownership before adding more logic.
- Test files should stay cohesive; ~600 LOC is the target, ~1000 LOC is the hard ceiling. Do not split tests just to satisfy a number if it creates artificial buckets.
- Do not use `// @ts-nocheck`. If a test probes a dynamic result shape, use a local cast at that assertion instead of disabling type checking for the file.

## Naming rules

- Names should encode ownership, not implementation history. Name files after the behavior they own, not after their history. Bad shapes: `shared.ts`, `helpers2.ts`, `parts/`, `new-runtime.ts`.
- Avoid generic `shared/`, `utils/`, `helpers/`, or `common/` directories unless there are multiple clear consumers and no better domain name.
- Barrels are allowed only as public/domain entrypoints. Do not hide unused re-export files behind them.

## Validation gates

Run the full gate (stops at the first failure):

```bash
npm run verify
```

It runs `typecheck`, `lint`, `format:check`, `check:dead-code`, `size`, then `npm test`. Run `npm run format` after edits; run `npm run lint:fix` only for safe autofixes. Do not suppress, downgrade, or baseline findings. Configuration: `.oxlintrc.json`, `.oxfmtrc.json`, `.fallowrc.json`. Vendored plugin `tools/oxlint/anti-slop/` is excluded from lint and format, and Fallow ignores only its `effect/**` subdirectory, so Fallow still analyzes the generic plugin files. The vendored generic plugin is repository-owned code, but `anti-slop.sha256` and the pristine archive record the installed BASE. `cd tools/oxlint && sha256sum -c anti-slop.sha256` must fail only on `anti-slop/shared/dictionary-types.ts`, the one named deviation in `UPSTREAM.md`; record any further local change there; provenance and the pristine archive are in `tools/oxlint/anti-slop/UPSTREAM.md`. Fallow follows `package.json` scripts, so add a `test:*` script for every new manual script in `scripts/`.

Every `git commit` runs `.githooks/pre-commit` (`format:check`, `lint`, `check:dead-code`, `typecheck` on a copy of the staged content, about 15 s). `bun install` enables it through the `prepare` script. Fix and restage on failure; do not commit with `--no-verify`.

`npm run size` enforces `src/**` <= 600 LOC and `test/**` <= 1000 LOC and exits non-zero on the first violation.

- Run `npm run verify` alone on the machine: the live-process suites (`test/vf/supervisor*.test.ts`, `test/vf/*-live.test.ts`, `test/runtime/worktree-*.test.ts`) fail on timing when another full suite or a coverage-instrumented run shares the CPU. Measure coverage with the focused suites of the change, not with `test/test.ts`.
- A test fixture that starts a process in its own process group must keep a parent alive to reap it (pattern: `useDetachedTmux` in `test/runtime/worktree-resume-start.test.ts`). The stop proof in `src/worktree/liveness.ts` counts a zombie as a live group member, so an unreaped fixture keeps a worktree "not proven stopped" and the test fails under a runner that reaps orphans late.

## Live behavior validation

Unit tests use fake mux backends. For changes to subagent runtime behavior, also run live repros. Do not rely on fakes alone for:

- detached/background launches
- blocking / wait / join / detach semantics
- prompt/runtime coordination
- frontmatter runtime behavior
- env-var-controlled runtime branches
- session / steer / resume behavior
- mux / pane lifecycle behavior

### Model refs are per-user

Model and provider refs are part of each user's own Pi config. Another contributor's Pi will not have the same providers.

- For any live Pi run, ask the user which model to use (`PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking]` for the Herdr smokes).
- Never hardcode provider/model refs in this file, in tests, or in scripts, and never assume a ref exists.
- Prefer `thinking high` for non-trivial orchestration changes.
- Do not trust a single-model pass; test with at least two models from different families the user has available.

### Live-test agents

This repo does not commit fixed smoke agents (`.pi/` is gitignored). For each live repro, create a temporary agent file shaped for the behavior under test, either under `.pi/agents/` or under a temp root pointed at by `PI_CODING_AGENT_DIR`, then delete it after. Remove it (or set `enabled: false`) once the repro is done.

### Standard live-test procedure

- Prefer `pi -p` for deterministic repros. A `pi -p` parent has no UI, so it launches `mode: interactive` agents as background children (`shouldUseBackgroundLaunch` in `src/launch/policy.ts`). For interactive-child and async-parent lifecycle/sidebar repros, use interactive TUI Pi and submit the prompt **after startup**: print/RPC/JSON and CLI startup prompts force synchronous child launches and mask the yielded interval. Also use the TUI for timeout and idle-progress repros: the status widget (`src/runtime/widget.ts`) refreshes running children every 80 ms only when the parent has a UI, so `pi -p` cannot show widget interference.
- Build every live Pi run from the helpers in `scripts/live-test-common.mjs` and `scripts/live-test-config.mjs`, not by hand: a private temp config root as `PI_CODING_AGENT_DIR`, filled by `copyLiveConfig()` (it drops `packages`); the environment from `buildRootPiEnv()`, or `rootIsolationUnsetFlags()` and `rootIsolationBlankAssignments()` in a shell command; and `pi --no-extensions -e <this checkout>/src/index.ts --session-dir <temp dir>`. `setup()` and `runPi()` do all of this for a `pi -p` run; `scripts/test-live-herdr-pi.mjs` builds the TUI form. Plain `pi` loads the pi-subagents copy installed in the user's Pi config, which may be another checkout, so its pass does not test this checkout.
- In that root every child loads `src/tools/subagent-done.ts` from this checkout, but a child without an `extensions:` list gets the rest of pi-subagents, including the spawn tools, only from the root's `extensions/` folder, which `setup()` leaves empty. When such a child must spawn, link this checkout there as `extensions/pi-subagents`.
- Inspect session JSONL when behavior is subtle.
- Check both parent and child sessions.
- For env-var or frontmatter branches, test both enabled and disabled states.
- When a live repro needs a child to outlast `timeout:` or stay busy, make a fixture extension stall it (an awaited promise in a `before_agent_start` handler, ended by `ctx.signal`). Models do not reliably obey "run `sleep 300`": some shorten or skip the wait, so the timeout never fires.

### Classify parent/child outcomes

When evaluating parent/child behavior, classify each outcome:

- `duplicate` — parent and child did the same work.
- `auxiliary` — child did work that did not advance the parent's goal.
- `clean_yield` — child did the delegated work and the parent surfaced it.

For guard or coordination changes, verify whether direct parent tools were blocked when expected, allowed when opt-out was enabled, and whether the behavior held for the full parent response rather than one internal continuation step.

### Cleanup

After live testing:

- restore or delete any temporary agent files created for the repro
- remove temporary session dirs if no longer needed
- clear test-only environment variables

## Agent skills

### Issue tracker

Issues live as local markdown files under `.scratch/<feature-slug>/issues/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

- When adding an ADR: `.gitignore` ignores every file in `docs/adr/` that has no `!docs/adr/<file>` line. Add that line for an ADR that must be tracked.
