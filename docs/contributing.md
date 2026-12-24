# Contributing

A change to pi-subagents must pass `npm run verify`. The `pre-push` hook runs it.

## Requirements

Run `bun install` in the checkout. It installs the dependencies and enables the Git hooks. `bun.lock` is the lockfile of this repository, and `package-lock.json` is ignored.

| Tool | Needed for |
| --- | --- |
| Node.js that runs TypeScript files without a flag | Every test and script |
| `bun` on `PATH` | `bun install`, and the tests that start a child from a Bun-compiled parent |
| `git` | The worktree tests and the hooks |

`npm test` needs no model, no network, no Python, and no Herdr app. It runs against a fake `herdr-core` and a fake verifier runtime.

## Test commands

| Command | What it proves |
| --- | --- |
| `npm run verify` | The full gate: every static check, then `npm test`. It stops at the first failure. |
| `npm test` | Every `test/**/*.test.ts` and `src/**/test/*.test.ts` file passes. Each file runs in its own process, and a test fails after 5 minutes. |
| `npm run verify:fast` | Every static check and `test:fast` pass. Use it while you work, not as the gate. |
| `npm run test:fast` | The test files that took under 4 seconds in the last `npm test` pass, and so do files with no recorded time. |
| `node --test <file>` | One test file passes. |

Run `npm run verify` with nothing else heavy on the machine. Tests that start real processes fail on timing when another suite shares the CPU.

`test:fast` stops with an error until one `npm test` has recorded the durations in `node_modules/.cache/test-durations.json`.

Inside a Pi session that is itself a child, remove the inherited `PI_SUBAGENT_*` variables first. Leave the `$(...)` unquoted:

```bash
env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') npm run verify
```

Do the same before a live script, and set its own variables after the `$(...)`.

## Static checks

| Command | Tool | What it checks |
| --- | --- | --- |
| `npm run lint` | Oxlint | Types and lint rules. This command is also the typecheck. |
| `npm run format:check` | Oxfmt | Formatting of `src`, `test`, `scripts`, and the repository's own lint plugins. |
| `npm run check:dead-code` | Fallow | Unused files, exports, types, and dependencies, circular imports, and Pi imports in files that must load without Pi. |
| `npm run size` | `scripts/check-file-sizes.mjs` | At most 600 lines per file in `src`, and at most 1000 per file in any `test` folder. |

Two commands change files:

- `npm run format` formats the same folders that `format:check` reads.
- `npm run lint:fix` applies the safe lint fixes.

The configuration is in `.oxlintrc.json`, `.oxfmtrc.json`, and `.fallowrc.json`. `docs/adr/0009-lint-rules-keep-code-and-tests-honest.md` records the policy behind the lint rules for comments and tests.

## Git hooks

| Hook | What it runs | On which content |
| --- | --- | --- |
| `pre-commit` | `format:check`, `lint`, `check:dead-code`, `size`, and `test:fast` | A copy of the staged files |
| `pre-push` | `npm run verify` | A copy of the commit at the tip of each pushed ref |

- Unstaged edits and untracked files do not affect either hook.
- `pre-commit` skips `test:fast` until `npm test` has recorded the durations.
- Both hooks remove the inherited `PI_SUBAGENT_*` variables themselves.
- `bun install` sets `core.hooksPath` to `.githooks`. If the checkout already has another value, the install keeps it and prints a warning. Run `git config core.hooksPath .githooks` to enable the hooks.

## Live scripts

A live script proves what `npm test` cannot: the behavior of a real model, the real Herdr app, or a real Pi process. `npm run verify` runs none of them. When you change a behavior that a live script asserts, update its scenario too.

Runs with a model spend real tokens. Name the model in `PI_SUBAGENT_LIVE_MODEL`:

```bash
PI_SUBAGENT_LIVE_MODEL=provider/model:high npm run test:e2e-live-interrupt
```

Scripts that need the Herdr app open a test space in the running app, so they need a second opt-in:

```bash
PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 PI_SUBAGENT_LIVE_MODEL=provider/model npm run test:live-herdr-pi
```

In the "Needs" column, "model" means `PI_SUBAGENT_LIVE_MODEL`. "Herdr app" means the running app, `herdr-core` and `herdr-app` on `PATH`, and `PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1`. The last column names the variables that only some scripts read. [Variables of the live scripts](#variables-of-the-live-scripts) explains them all.

| Script | What it proves | Needs | Own variables |
| --- | --- | --- | --- |
| `test:e2e-live-builtin-tools` | Real children get the built-in extensions, MCP servers, and project skills that their agent definition selects, also after a resume and in a timeout wrap-up. | Model | `PI_SUBAGENT_LIVE_BUILTIN_SCENARIOS` |
| `test:e2e-live-background-parent` | A `pi -p` parent and its background children exchange notes, questions, and answers. A nested parent stays alive until its own child reports. | Model | `PI_SUBAGENT_LIVE_EVIDENCE_DIR`, `PI_SUBAGENT_LIVE_HOLD_LIMIT_MS` |
| `test:e2e-live-interrupt` | A `pi -p` parent interrupts a background child that is stuck in a tool call or in a codemode script. | Model | `PI_SUBAGENT_LIVE_EVIDENCE_DIR`, `PI_SUBAGENT_LIVE_HOLD_LIMIT_MS` |
| `test:e2e-live-bash-move` | A `pi -p` parent moves a child's running `bash` call to the background, and the child later gets the exit message. | Model | `PI_SUBAGENT_LIVE_EVIDENCE_DIR` |
| `test:e2e-live-status` | A parent learns from `subagent_status` alone what a child's jobs printed and which command a child is stuck in. | Model | `PI_SUBAGENT_LIVE_EVIDENCE_DIR`, `PI_SUBAGENT_LIVE_HOLD_LIMIT_MS`, `PI_SUBAGENT_LIVE_STATUS_JOB_SECONDS` |
| `test:e2e-live-idle-alert` | Alerts about silent calls and parked sessions reach the parent, and none arrives when the call prints or the alert is off. | Model | `PI_SUBAGENT_LIVE_EVIDENCE_DIR`, `PI_SUBAGENT_LIVE_IDLE_LIMIT_SECONDS` |
| `test:e2e-live-busy-parent` | Benchmark: how long a child's question waits while its parent runs a long command. | Model | `PI_SUBAGENT_LIVE_REPO`, `RUNS`, `OUT`, `SLOW_CHECK_SECONDS`, `SLOW_CHECK_FAIL` |
| `test:e2e-live-child-role` | Benchmark: how a child handles an open decision, an approval that its parent passes on, and its final report. | Model | `PI_SUBAGENT_LIVE_REPO`, `RUNS`, `OUT`, `CELL` |
| `test:live-swarm` | A `/swarm` lead launches children in parallel, finishes its board, and leaves a fixture repository whose tests pass. | Model | None |
| `test:e2e-live-verified-fanout` | An LLM-as-a-verifier run ranks a deliberately broken attempt last and hands back a winner that passes the tests. | `PI_SUBAGENT_ALLOW_VERIFIED_E2E=1`, a model for the attempts, a verifier model, and network for the Python packages | `PI_SUBAGENT_VF_E2E_*`, `PI_SUBAGENT_LLM_VERIFIER_VENV`, `VF_E2E_REAL_PI` |
| `test:live-verifier-runtime` | The real `llm-verifier` package installs and meets the same contract as the fake runtime. | Network, and `uv` or `python3` with `venv` | `DEEPSEEK_API_KEY` |
| `test:live-herdr-pi` | One child at a time opens in the right pane, tab, or hidden terminal, gets its `cwd` and `env`, and closes. | Model, Herdr app | None |
| `test:live-herdr-core-pi` | Several children are placed correctly when space runs out. It also covers background status, resume, timeout wrap-up, nesting, and a child that outlives its parent. | Model, Herdr app | None |
| `test:live-herdr-timeout-wrap-up` | A blocked interactive child is replaced by a report-only run of the same session, which finishes before the original time limit. | Model, Herdr app | None |
| `test:live-herdr-wait-answer` | An interactive child asks its parent and waits, also through a reload, a takeover, a missed deadline, and a killed parent. | Model, Herdr app | `PI_SUBAGENT_LIVE_EVIDENCE_DIR`, `PI_SUBAGENT_LIVE_HOLD_LIMIT_MS` |
| `test:live-herdr-interrupt` | A parent in the terminal UI interrupts an interactive child that is stuck in a tool call, and wakes an idle one. | Model, Herdr app | `PI_SUBAGENT_LIVE_EVIDENCE_DIR`, `PI_SUBAGENT_LIVE_HOLD_LIMIT_MS` |
| `test:live-herdr-status` | The terminal UI draws the `subagent_status` results, collapsed and expanded. | Model, Herdr app | `PI_SUBAGENT_LIVE_EVIDENCE_DIR`, `PI_SUBAGENT_LIVE_HOLD_LIMIT_MS`, `PI_SUBAGENT_LIVE_STATUS_JOB_SECONDS` |
| `test:live-herdr-cache-warming` | Cache warming works against a real provider, and the refreshes of one wait show as one line with their summed cost. | Model, Herdr app | `PI_SUBAGENT_LIVE_CACHE_PROMPT_TOKENS`, `PI_SUBAGENT_LIVE_PI_WARMS_WAITS` |
| `test:cache-warming-sdk` | Cache warming works in the installed Pi SDK and Pi's bundled CLI, against a mock provider. | Nothing extra | None |
| `test:live-test-teardown` | The cleanup helper of the live scripts stops the processes it owns and removes the copied credentials. | `ps` | None |

A Herdr script without its opt-in variables prints a `SKIP` line and exits with 0. A `SKIP` line proves nothing about the behavior. `test:live-herdr-core-pi` skips only without the window opt-in, and fails when just the model is missing. It exits with 2 when it could not set up one of its placement checks, for example in a small window.

Only one Herdr script runs at a time. A second one refuses to start while the first holds the lock.

`test:e2e-live-builtin-tools` and `test:live-swarm` refuse a temporary folder inside your home folder. Set `TMPDIR` to a folder outside it.

`npm run bench:observation` is a local benchmark without a model. It times `subagent_status` reads of a large session file. `BENCH_SESSION_MB` sets the size of that file, and the default is 50.

### Choose scenarios

These scripts take scenario names as arguments and run all scenarios by default:

- `test:e2e-live-background-parent`
- `test:e2e-live-interrupt`
- `test:e2e-live-status`
- `test:e2e-live-idle-alert`
- `test:live-herdr-wait-answer`
- `test:live-herdr-interrupt`

```bash
PI_SUBAGENT_LIVE_MODEL=provider/model npm run test:e2e-live-status -- stuck
```

An unknown name stops the script with a list of the valid names. `test:e2e-live-builtin-tools` and `test:e2e-live-child-role` select with a variable instead.

`test:cache-warming-sdk` takes the package folder of another Pi build as its first argument.

### Variables of the live scripts

Every script that needs a model reads these variables:

| Variable | Effect |
| --- | --- |
| `PI_SUBAGENT_LIVE_MODEL` | The model of the parent and its children, as `provider/model[:thinking]`. Required, except when `test:e2e-live-verified-fanout` gets its models from its own variables. |
| `PI_E2E_PI_BIN` | The `pi` to run. Default: `pi` on `PATH`. |
| `PI_SUBAGENT_KEEP_E2E_TMP` | `1` keeps the temporary folder of the run. That folder can hold a copy of your credentials, so delete it afterwards. |
| `PI_CODING_AGENT_DIR` | The [agent dir](reference/settings.md#agent-dir) whose credentials and settings the run copies, when it holds an `auth.json`. Default: `~/.pi/agent`. |

These variables belong to the Herdr scripts:

| Variable | Effect |
| --- | --- |
| `PI_SUBAGENT_ALLOW_LIVE_WINDOWS` | `1` allows the script to open a test space in the running Herdr app. |
| `PI_SUBAGENT_LIVE_LOCK_PATH` | The lock file that keeps two Herdr scripts from running at once. Default: a file per user in the system temporary folder. |

The scripts that name them in the table above read these variables:

| Variable | Effect |
| --- | --- |
| `PI_SUBAGENT_LIVE_EVIDENCE_DIR` | A folder that receives the session files and a `summary.json` per scenario. |
| `PI_SUBAGENT_LIVE_HOLD_LIMIT_MS` | How long a fixture tool call of a child holds before it gives up. Default: 150000. |
| `PI_SUBAGENT_LIVE_BUILTIN_SCENARIOS` | A comma-separated selection of `V1`, `V2`, `V3`, `V4`, `V5a`, `V5b`, `V6`, `V7`, `V8`, `S1`, and `S2`. Default: all. |
| `PI_SUBAGENT_LIVE_STATUS_JOB_SECONDS` | How long the child's first job keeps printing. Default: 90. |
| `PI_SUBAGENT_LIVE_IDLE_LIMIT_SECONDS` | The idle alert limit of the run. Default: 60. |
| `PI_SUBAGENT_LIVE_CACHE_PROMPT_TOKENS` | The size of the system prompt, about this many tokens. Default: 200000. Raise it for a cheap model, because nothing warms when a cache miss costs too little. |
| `PI_SUBAGENT_LIVE_PI_WARMS_WAITS` | `1` checks instead that Pi's own warmer and pi-subagents never both warm in one cycle. |
| `PI_SUBAGENT_LIVE_REPO` | The pi-subagents checkout that a benchmark loads. Default: this checkout. |
| `RUNS` | The number of benchmark runs, per cell for `test:e2e-live-child-role`. Default: 1. |
| `OUT` | A JSONL file that gets one line per benchmark run. |
| `CELL` | A comma-separated selection of `decision`, `decision-no-messaging`, `approval`, `approval-no-messaging`, `report`, and `decision-fork`. Default: all. |
| `SLOW_CHECK_SECONDS` | How long the parent's command runs in `test:e2e-live-busy-parent`. Default: 90. |
| `SLOW_CHECK_FAIL` | `1` makes that command exit with 3. |
| `DEEPSEEK_API_KEY` | Adds one real request to DeepSeek to `test:live-verifier-runtime`. |

`test:e2e-live-verified-fanout` has its own group:

| Variable | Effect |
| --- | --- |
| `PI_SUBAGENT_ALLOW_VERIFIED_E2E` | `1` allows the run. Required. |
| `PI_SUBAGENT_VF_E2E_VERIFIER_MODEL` | The verifier model. It must return logprobs through an OpenAI-format API. Required without the mock verifier. |
| `PI_SUBAGENT_VF_E2E_MOCK_VERIFIER` | `1` uses a mock verifier instead of a verifier model. |
| `PI_SUBAGENT_VF_E2E_MODEL` | The model of the attempts. Default: `PI_SUBAGENT_LIVE_MODEL`. |
| `PI_SUBAGENT_VF_E2E_BROKEN_SLOT` | The attempt that the run breaks on purpose, from 1 to 3. Default: 3. |
| `PI_SUBAGENT_VF_E2E_TIMEOUT_MS` | The time limit of the run. Default: 1500000, which is 25 minutes. |
| `PI_SUBAGENT_LLM_VERIFIER_VENV` | The folder of a verifier environment that pi-subagents installed, to reuse it. Without it, every run installs a new one. |
| `VF_E2E_REAL_PI` | The `pi` that runs the attempts. Default: `PI_E2E_PI_BIN`, then `pi` on `PATH`. |

[Environment variables](reference/environment-variables.md) lists the variables that pi-subagents itself reads.

### Compare two versions with a benchmark

Run the benchmark once against a baseline checkout and once against your change, with the same model:

```bash
PI_SUBAGENT_LIVE_MODEL=provider/model PI_SUBAGENT_LIVE_REPO=../baseline RUNS=5 OUT=before.jsonl npm run test:e2e-live-child-role
PI_SUBAGENT_LIVE_MODEL=provider/model RUNS=5 OUT=after.jsonl npm run test:e2e-live-child-role
```

A `test:e2e-live-child-role` line with `"ok":false` did not measure its cell. Its `invalid` field says why. Leave it out of the comparison.

### Add a live script

Add one only when no unit test and no existing live script can prove the behavior. Give it a `test:*` entry in `package.json`, or `check:dead-code` reports it as an unused file. Add it to the table on this page. `scripts/AGENTS.md` describes the helpers that a live script builds on.
