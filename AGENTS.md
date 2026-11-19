# AGENTS.md

pi-subagents is a Pi package extension (entry `src/index.ts`) that launches named agents as separate Pi processes. `README.md` is the user contract and is long: read only the section for the behavior you touch (`grep -n '^##' README.md` indexes it) and update that section when user-facing behavior changes.

- `src/subagents.ts` is wiring only (event hooks, tool registration). Logic lives with its owner: `src/agents/` (definitions, catalog, titles), `src/launch/` (child launch plan, policy, command, resume args, prompt artifacts), `src/runtime/` (running state, wait/join, shutdown, watchers, result routing, widgets), `src/session/` (JSONL session helpers, fork sessions), `src/tools/` (Pi tools and tool policy), `src/mux/` (herdr-core internals; `src/mux.ts` is the public barrel), `src/vf/` (LLM-as-a-verifier runs and the detached supervisor), `src/worktree/` (child worktrees). `src/artifact-storage.ts` owns artifact roots and paths; `src/types.ts` holds shared runtime types only.
- `src/vf/supervisor/verified-main.ts` runs detached, outside Pi: its runtime import closure (`src/worktree/*.ts` included, its tests not) is the `pi-free` zone, explained in `.fallowrc.json` and enforced by `check:dead-code` and `lint` (`tools/oxlint/pi-free/`, a syntax guard, not a sandbox). To use host code from the zone, move the Pi-free part into a leaf such as `src/agents/config-dir.ts` and add it to the zone list in `.fallowrc.json` and `.oxlintrc.json`. Pi-facing worktree code lives with its owner (`src/launch/worktree-launch.ts`, `src/runtime/worktree-*.ts`), not in `src/worktree/`.
- Tests live in `src/<area>/test/` beside their subject, or in `test/` when they span areas; read `test/AGENTS.md` before writing a test in either place.
- Name files after the behavior they own, never after history or shape (shared, helpers2, part-1, utils). A barrel is a public entrypoint only.
- State that must survive Pi's `/reload` lives in a versioned `globalThis.piSubagents…V<n>` slot; bump `<n>` when its structure changes, and add behavior as functions over the slot value, not as class members.
- Add a timer, file watcher or socket to the child extension graph with `unref()` and close it in `session_shutdown`; the one exception is a wait's own deadline timer in a tool call (`src/tools/answer-wait-tool.ts`). Pi's print mode returns without `process.exit`, so a live handle keeps a `pi -p` child running, and its parent, which waits for the child's `exit` event (`src/runtime/background-watch.ts`), never gets the result.
- A message steered at session start in print mode does not trigger a turn (`triggerTurn: ctx.mode !== "print"` in `src/subagents.ts`): the `-p` process has its own prompt, and a second turn at start crashes extensions that hold stale contexts.

## Commands

| Command | What it does |
| --- | --- |
| `bun install` | Installs dependencies and enables `.githooks/pre-commit`. `bun.lock` is authoritative; `package-lock.json` is gitignored. |
| `npm run verify` | Full gate. Run before handoff, alone on the machine (see below). |
| `npm run verify:fast` | The static checks and the test files that took under 4 s in the last `npm test`. A quick check while working, not the gate. |
| `npm run format` | Run after edits. `npm run lint:fix` only for safe autofixes. |
| `hyperfine -N 'pi -ne --offline --no-mcp --help' 'pi -ne --offline --no-mcp -e src/index.ts --help'` | Startup cost of this extension. On a loaded machine wall time is noise: add `--export-json` and compare the median `instructions`. |

- Linux and macOS are both targets, with no per-machine setup: probe at runtime (`src/mux/runtime-probe.ts`), branch per platform at one boundary, and ask before a one-platform or platform-divergent solution, naming the portable alternative and its cost.
- `git commit` runs `.githooks/pre-commit` (`format:check`, `lint`, `check:dead-code`, `size` and `test:fast` on a copy of the staged content; `lint` is also the typecheck). `git push` runs `.githooks/pre-push` (`npm run verify` on each pushed commit). Fix, restage or recommit, try again; never `--no-verify`.
- Run `npm run verify` alone: the suites that start real processes (`*-live.test.ts`, `supervisor-runtime`, `worktree-*`, `durable-turn-*`, `answer-wait-process`, `root-messaging-ownership`, `message-receiver-exit`) fail on timing when another full suite or a coverage-instrumented run shares the CPU. Measure coverage with the focused suites of the change.
- In a Pi session that is itself a subagent, unset every inherited `PI_SUBAGENT_*` variable before any suite (`env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') node --test ...`), also in a quality-gate recipe's argv: the launch-env and wiring suites (`test/launch/parent-inbox-env.test.ts`, `test/subagents-wiring.test.ts`) fail on inherited values. Leave the `$(…)` unquoted: inside a quoted `bash -c` string it keeps its newlines, so `env -u NAME` runs alone and prints the whole environment, credentials included, into the check's log.
- `npm run size` fails on a ts/tsx/js/jsx file over 600 lines under `src/` (1000 for test files), counted as `split("\n").length`: a file whose `wc -l` is 600 already fails. Split by ownership before a file gets there.
- A module-level import, `require` or `createRequire` in the startup graph (`src/index.ts` and what it imports) is loaded through Pi's jiti: a natively resolved `typebox`, pi-ai or pi-tui is a second copy of Pi's bundled one and slows every start. Use static imports, `lazyTypeboxSchemas` (`src/tools/optional-dependency.ts`), or load on first use; measure with the hyperfine command above. The child extension graph (`src/tools/subagent-done.ts` and its imports) never imports them statically: a child must load without typebox.
- To validate Pi compatibility, align the `@earendil-works/pi-*` devDependencies and `bun.lock` with the release under test; peer ranges alone test nothing.
- `.gitignore` ignores `docs/adr/*` except files with their own `!docs/adr/<file>` line: add that line with a new ADR.
- A wait that ends at `session_shutdown` (a hold, a synchronous launch) also ends on the exit signal (`src/runtime/exit-signals.ts`, pinned by `test/runtime/durable-turn-process.test.ts`): on SIGTERM or SIGHUP, Pi's print, JSON and RPC modes abort the run and wait until it is idle before they emit `session_shutdown`.
- `ctx.shutdown()` does nothing in print mode. A `pi -p` child ends when its run settles or on a signal, such as the SIGTERM its caller's watcher sends; a watched child keeps `<session file>.durable-wait` (`src/session/run-open-marker.ts`) from `agent_start` until `agent_settled`, and its caller's watcher reaps only a settled run whose process did not exit.

## Live checks

- `npm run verify` never runs the live scripts (`scripts/test-live-*.mjs`, `scripts/test-e2e-live-*.mjs`; README § Testing says what each proves). A change to a behavior one of them asserts updates that script's scenario.
- The unit tests' fake `herdr-core` is not proof for subagent runtime changes (launch, wait/join/detach, timeouts, session/steer/resume, herdr-core terminals, env-var or frontmatter branches): run a live repro built from `scripts/live-test-common.mjs` with a model the user names (`PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking]`, never hardcoded; prefer `thinking high` for orchestration changes), with the branch on and off and with two model families, and read the parent and child session JSONL.

## Agent skills

- Issue tracker: local markdown under `.scratch/<feature-slug>/issues/`. See `docs/agents/issue-tracker.md`.
- Triage labels: the default five-role vocabulary. See `docs/agents/triage-labels.md`.
- Domain docs: single-context, `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
