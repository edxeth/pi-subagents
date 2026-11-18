# AGENTS.md

pi-subagents is a Pi package extension (entry `src/index.ts`) that launches named agents as separate Pi processes. `README.md` is the user contract and is long: read only the section for the behavior you touch (`grep -n '^##' README.md` indexes it) and update that section when user-facing behavior changes.

## Project map

- `src/subagents.ts` is wiring only (event hooks, tool registration). Logic lives with its owner: `src/agents/` (definitions, catalog, titles), `src/launch/` (child launch plan, policy, command, resume args, prompt artifacts), `src/runtime/` (running state, wait/join, shutdown, watchers, result routing, widgets), `src/session/` (JSONL session helpers, fork sessions), `src/tools/` (Pi tools and tool policy), `src/mux/` (herdr-core internals: detection, child terminals, placement, hosted background children; `src/mux.ts` is the public barrel), `src/vf/` (LLM-as-a-verifier runs and the detached supervisor), `src/worktree/` (child worktrees).
- `src/vf/supervisor/verified-main.ts` runs detached, outside Pi, so its runtime import closure (`src/worktree/**` included) loads no Pi package. That closure is the `pi-free` zone in `.fallowrc.json`: `check:dead-code` confines its value imports to the zone (top-level `import type` and `export type` may reach anything) and `lint` (`tools/oxlint/pi-free/`) rejects Pi specifiers, inline `{ type X }` forms, and loads the import graph cannot follow. To use host code from the zone, move the Pi-free part into a leaf such as `src/agents/config-dir.ts` and add it to the zone list in both configs. Pi-facing worktree code lives with its owner: `src/launch/worktree-launch.ts`, `src/runtime/worktree-*.ts`, `src/tools/worktree-*.ts`, `src/session/worktree-sidecar.ts`.
- `src/artifact-storage.ts` owns artifact roots and paths; `src/launch/prompt-artifacts.ts` writes launch prompt and task files. `src/types.ts` holds shared runtime types only.
- Name files after the behavior they own, never after history or shape (shared, helpers2, part-1, utils). A barrel is a public entrypoint only.

## Commands

| Command | What it does |
| --- | --- |
| `bun install` | Installs dependencies and enables `.githooks/pre-commit`. `bun.lock` is authoritative; `package-lock.json` is gitignored. |
| `npm run verify` | Full gate. Run before handoff, alone on the machine (see below). |
| `npm run verify:fast` | The static checks and the test files that took under 4 s in the last `npm test`. A quick check while working, not the gate. |
| `npm run format` | Run after edits. `npm run lint:fix` only for safe autofixes. |
| `hyperfine -N 'pi -ne --offline --no-mcp --help' 'pi -ne --offline --no-mcp -e src/index.ts --help'` | Startup cost of this extension. On a loaded machine wall time is noise: add `--export-json` and compare the median `instructions`. |

- Linux and macOS are both targets, with no per-machine setup: probe at runtime (`src/mux/runtime-probe.ts`), branch per platform at one boundary, and ask before a one-platform or platform-divergent solution, naming the portable alternative and its cost.
- `git commit` runs `.githooks/pre-commit` (`format:check`, `lint`, `check:dead-code`, `size` and `test:fast` on a copy of the staged content; `lint` is also the typecheck, `options.typeCheck` in `.oxlintrc.json`). `git push` runs `.githooks/pre-push` (`npm run verify` on a copy of each pushed commit, minutes on every core). Fix, restage or recommit, try again; never `--no-verify`.
- `npm run verify` alone: the live-process suites (`test/vf/supervisor-runtime.test.ts`, `test/vf/*-live.test.ts`, `test/runtime/worktree-*.test.ts`, `test/runtime/durable-turn-*.test.ts`, `test/tools/answer-wait-process.test.ts`, `test/runtime/root-messaging-ownership.test.ts`, `test/runtime/message-receiver-exit.test.ts`) fail on timing when another full suite or a coverage-instrumented run shares the CPU. Measure coverage with the focused suites of the change, not with the full suite.
- When running any suite from a Pi session that is itself a subagent: unset every inherited `PI_SUBAGENT_*` variable first (`env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') node --test ...`), also in a quality-gate recipe's argv. The launch-env and wiring suites read `process.env` as the process's own launch facts (`test/launch/parent-inbox-env.test.ts`, `test/subagents-wiring.test.ts`) and fail on the inherited values. Leave the `$(…)` unquoted: inside a quoted `bash -c` string it keeps its newlines, so `env -u NAME` runs alone and prints the whole environment, credentials included, into the check's log.
- When adding a Pi tool: `test/agents/registration-gating.test.ts`, `test/launch/config.test.ts` and `test/runtime/resume-grant.test.ts` pin the registered tool names, their exposure and the narrowed `--tools` string; update them with the tool.
- `npm run size` fails on a ts/tsx/js/jsx file over 600 lines under `src/` or over 1000 under `test/`, counted as `split("\n").length`: a file whose `wc -l` is 600 already fails under `src/`. Split by ownership before a file gets there.
- When adding a module-level import, `require`, or `createRequire` to the startup graph (`src/index.ts` and what it imports): Pi loads this package through jiti, so a natively resolved `typebox`, pi-ai, or pi-tui is a second copy of Pi's bundled one and slows every start. Use static imports, `lazyTypeboxSchemas` in `src/tools/optional-dependency.ts`, or load on first use; measure with the hyperfine command above.
- When changing a file under `tools/oxlint/anti-slop/`: it is vendored, with one recorded deviation. Record yours in `tools/oxlint/anti-slop/UPSTREAM.md` and keep `cd tools/oxlint && sha256sum -c anti-slop.sha256` failing only on the files that file names.
- When validating Pi compatibility: align the `@earendil-works/pi-*` devDependencies and `bun.lock` with the release under test; peer ranges alone test nothing.
- When adding an ADR: `.gitignore` ignores `docs/adr/*` except files with their own `!docs/adr/<file>` line; add that line.
- When adding a timer, file watcher, or socket to the child extension graph (`src/tools/subagent-done.ts` and its imports): `unref()` it and close it in `session_shutdown`. Pi's print mode returns without `process.exit`, so a live handle keeps a `pi -p` child running, and its parent, which waits for the child's `exit` event (`src/runtime/background-watch.ts`), never gets the result.
- When adding a wait that ends at `session_shutdown` (a hold, a synchronous launch): on SIGTERM or SIGHUP, Pi's print, JSON and RPC modes abort the run and wait until it is idle before they emit `session_shutdown`, so end the wait from the exit signal too (`src/runtime/exit-signals.ts`, pinned by `test/runtime/durable-turn-process.test.ts`).
- When changing how a `pi -p` child ends: `ctx.shutdown()` does nothing in print mode (Pi binds no shutdown handler). The child ends when its run settles or on a signal, such as the SIGTERM its caller's watcher sends; `src/session/run-open-marker.ts` says when.
- When changing a behavior that a live script asserts: `npm run verify` never runs `scripts/test-e2e-live-*.mjs` or `scripts/test-live-*.mjs`, so grep them for the old behavior and update the scenario.
- When changing subagent runtime behavior (launch, wait/join/detach, timeouts, session/steer/resume, herdr-core terminals, env-var or frontmatter branches): the unit tests' fake `herdr-core` is not proof. Run a live repro built from `scripts/live-test-common.mjs` with a model the user names (`PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking]`; model refs are per-user, never hardcode one; prefer `thinking high` for orchestration changes), with the branch on and off, and with two models from different families; read the parent and child session JSONL. For delegated cache warming, give the session a system prompt whose cache rewrite costs more than Pi's warming threshold (`MINIMUM_EXPECTED_SAVINGS_USD` in `src/runtime/cache-warming-policy.ts`), or nothing warms, and read the warmer's cancel reasons with `PI_SUBAGENT_TRACE_LOG=<file>`.

## Agent skills

- Issue tracker: local markdown under `.scratch/<feature-slug>/issues/`. See `docs/agents/issue-tracker.md`.
- Triage labels: the default five-role vocabulary. See `docs/agents/triage-labels.md`.
- Domain docs: single-context, `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
