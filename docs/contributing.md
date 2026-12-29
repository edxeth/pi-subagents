# Contributing

Test your change before you push it. When a user can see the change, update its page in `docs/`. [GLOSSARY.md](../GLOSSARY.md) defines the terms used in the code and in the design records in `docs/adr/`.

## Set up

Install Git, Bun, and Node.js 24 or later. Then run `bun install` in your checkout to install the dependencies and turn on the Git hooks. Commit any changes to `bun.lock`.

## Test your change

Run `npm test` once first, because it records which test files are fast. Before you push, close other heavy programs and run `npm run verify`. Some tests start real processes and can fail on a busy machine. If your Pi session is itself a child, read [Test inside a child](#test-inside-a-child) first.

| Command | What it runs |
| --- | --- |
| `npm run verify` | All static checks, then all tests on Node and the cache-warming compatibility tests on Bun. It stops at the first step that fails. |
| `npm run verify:fast` | All static checks, then the fast tests. Use it while you work. |
| `npm test` | Every `*.test.ts` file under `test`, and those in the `test` folders under `src` |
| `npm run test:fast` | The test files that took under 4 seconds in the last `npm test` |
| `node --test <file>` | One test file |

`npm test` needs no model, network, Python, or Herdr app.

### Test inside a child

A Pi session that is itself a child has its own `PI_SUBAGENT_*` variables. This command removes them, so that the tests do not read them. Copy it without adding quotes. With quotes around `$(...)`, it removes nothing. With quotes around the whole command, it can print your environment, including API keys.

```bash
env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') npm run verify
```

For a live script, put its own variables after `$(...)`. The Git hooks remove the inherited variables themselves.

### Static checks

| Command | What it checks |
| --- | --- |
| `npm run lint` | Types and lint rules |
| `npm run format:check` | Formatting |
| `npm run check:dead-code` | Unused files, exports, types, and dependencies, and circular imports |
| `npm run size` | TypeScript files stay under 600 lines in `src` and under 1000 in a `test` folder |

`npm run format` fixes the formatting, and `npm run lint:fix` applies the safe lint fixes. The [design record on lint rules](adr/0009-lint-rules-keep-code-and-tests-honest.md) explains the rules for comments and tests.

## Write the docs

The README and the pages under `docs/` are for people who use pi-subagents, and for their agents. Follow these rules when you change a page:

1. Say what the reader types or sets, and what happens next. Leave out how the code does it. No function names, no source files, no internal folders.
2. Show prompts, fields, settings, and commands that the reader enters. Do not show the calls that a model makes, and do not document tool parameters.
3. Use plain words. The names are agent, parent, child, your session, task, report, field, background job, worktree, branch, and limit. A word that Pi shows on screen or needs in a file stays in code font, explained once.
4. Use as few words as the meaning allows. A guide has about 100 lines at most.
5. State the normal case and stop. Add an exception only when the reader would lose work, money, or a secret, or would get stuck without a message. Put that warning before the step that carries the risk.
6. Open a page with what the reader can do with the feature and when to use it.
7. Give each fact one home, and link to it from other pages. Field facts belong in [Agent definition fields](reference/frontmatter.md), variables in [Environment variables](reference/environment-variables.md), and shortcuts and files in [Settings and files](reference/settings.md).
8. Describe the present version. What changed from version 2 belongs only in [Migrate from version 2](migrating-from-v2.md).
9. Before you commit a change to a page, check each changed statement against the code and run each changed example as written.

## Git hooks

`git commit` runs the static checks and the fast tests on your staged files. `git push` runs `npm run verify` on the last commit of each branch that you push. Neither includes unstaged or untracked work.

If `bun install` warns about an existing `core.hooksPath`, check which hooks it selects. To replace them with the hooks of this repository, run `git config core.hooksPath .githooks`.

## Live scripts

A live script checks what `npm test` cannot, such as a real model or the real Herdr app. `npm run verify` runs none of them. When you change a behavior that a live script checks, update the script too.

### Scripts that need a model

These scripts send paid model requests. Name the model for the parent and its children, with an optional thinking level after the colon:

```bash
PI_SUBAGENT_LIVE_MODEL=provider/model:high npm run test:e2e-live-interrupt
```

| Script | What it checks |
| --- | --- |
| `test:e2e-live-builtin-tools` | Children get the built-in extensions, MCP servers, and project skills that their agent selects, also after a resume. |
| `test:e2e-live-background-parent` | A `pi -p` parent and its children exchange notes, questions, and answers. A child waits for the reports of its own children. |
| `test:e2e-live-interrupt` | A `pi -p` parent interrupts a child that is stuck in a tool call or a `codemode` script. |
| `test:e2e-live-bash-move` | A `pi -p` parent moves a child's running command to the background, and the child gets a message when it ends. |
| `test:e2e-live-status` | A parent can see what a child's background jobs printed and which command a child is stuck in. |
| `test:e2e-live-idle-alert` | Alerts arrive for a silent command and for a long wait on a background job. None arrives when the command prints or the alert is off. |
| `test:e2e-live-limits` | A child of a `pi -p` parent acts on its own limits: a slow command moves to the background, an endless one is stopped, and the child reports before its time limit. The parent stops a frozen child. |
| `test:live-swarm` | A `/swarm` parent runs children in parallel, completes its task list, and leaves passing tests. |
| `test:e2e-live-busy-parent` | Measures how long a child waits for an answer while its parent runs a command. |
| `test:e2e-live-child-role` | Measures how a child handles open decisions, approvals that its parent passes on, and its final report. |

### Scripts that need the Herdr app

These scripts also send paid model requests. Run one at a time, with the Herdr app open and `herdr-core` and `herdr-app` on your `PATH`. They do not pass the variables of your shell to Pi. If your API key is only in such a variable, save it with `/login` in Pi first.

```bash
PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 PI_SUBAGENT_LIVE_MODEL=provider/model npm run test:live-herdr-pi
```

A `SKIP` line means that nothing was tested, although the script exits with 0. Check both variables.

| Script | What it checks |
| --- | --- |
| `test:live-herdr-pi` | A child opens in the right pane, tab, or hidden terminal, gets its `cwd` and `env`, and closes. |
| `test:live-herdr-core-pi` | Several children open in the right places, also when space runs out. Covers resume, the final report at the time limit, children of children, and a child that outlives its parent. Exit code 2 means that some checks could not run, for example in a small window. |
| `test:live-herdr-limits` | An interactive child that waits for a person is left alone at its idle limit. One that is busy near its time limit stops its command, reports, and closes. A frozen one is stopped after an alert, or when its parent stops it. |
| `test:live-herdr-wait-answer` | An interactive child waits for its parent's answer. Covers a reload, **Escape** in the child, a missed deadline, and a killed parent. |
| `test:live-herdr-interrupt` | A parent interrupts an interactive child that is stuck in a tool call, and wakes one that waits for input. |
| `test:live-herdr-status` | The `subagent_status` results display correctly, collapsed and expanded. |
| `test:live-herdr-cache-warming` | Paid requests keep a waiting parent's prompt cached, and each wait shows one total cost. |

### Scripts without the Herdr app or a required model

| Script | What it checks |
| --- | --- |
| `test:live-verifier-runtime` | The real `llm-verifier` package installs and behaves like the fake one in the tests. Needs network, and `uv` or `python3` with `venv`. If `DEEPSEEK_API_KEY` is set, it also sends one paid request to DeepSeek. |
| `test:cache-warming-sdk` | Prompt caching during a wait works in Pi's SDK and command line, against a mock provider. To test another Pi build, add `-- <its package folder>`. |
| `test:live-test-teardown` | The live scripts stop their processes and delete the copied credentials. Needs `ps`. |
| `bench:observation` | Measures how fast `subagent_status` reads a large session file. `BENCH_SESSION_MB` sets the size in megabytes. Default: 50. |

### Test the verifier

`test:e2e-live-verified-fanout` sends paid model requests. It needs network, and `uv` or `python3` with `venv`. It breaks one of three runs on purpose. The verifier must rank that run last and pick one that passes the tests.

| Variable | Effect |
| --- | --- |
| `PI_SUBAGENT_ALLOW_VERIFIED_E2E` | `1` allows the run. Required. |
| `PI_SUBAGENT_VF_E2E_VERIFIER_MODEL` | The verifier model. Required without the mock verifier. It must return `logprobs` (see [Verifier models](reference/verifier-models.md)). |
| `PI_SUBAGENT_VF_E2E_MOCK_VERIFIER` | `1` uses a mock verifier instead. |
| `PI_SUBAGENT_VF_E2E_MODEL` | The model for each run. Default: `PI_SUBAGENT_LIVE_MODEL`. |
| `PI_SUBAGENT_VF_E2E_BROKEN_SLOT` | The run to break, from 1 to 3. Default: 3. |
| `PI_SUBAGENT_VF_E2E_TIMEOUT_MS` | The time limit in milliseconds. Default: 1500000 (25 minutes). |
| `PI_SUBAGENT_LLM_VERIFIER_VENV` | An existing verifier installation to reuse. Default: install a new one. |
| `VF_E2E_REAL_PI` | The `pi` for each run. Default: `PI_E2E_PI_BIN`, then `pi` on `PATH`. |

### Choose scenarios

To run only some scenarios, name them after `--`, as in `npm run test:e2e-live-status -- stuck`. An unknown name prints the valid ones. This works for `test:e2e-live-background-parent`, `test:e2e-live-interrupt`, `test:e2e-live-status`, `test:e2e-live-idle-alert`, `test:e2e-live-limits`, `test:live-herdr-wait-answer`, `test:live-herdr-interrupt`, and `test:live-herdr-limits`.

### Variables of the live scripts

The first three apply to every script that runs a model.

| Variable | Read by | Effect |
| --- | --- | --- |
| `PI_E2E_PI_BIN` | All | The `pi` to run. Default: `pi` on `PATH`. |
| `PI_CODING_AGENT_DIR` | All | The folder whose credentials and settings the run copies, if it has an `auth.json`. Default: `~/.pi/agent`. |
| `PI_SUBAGENT_KEEP_E2E_TMP` | All | The temporary folder of a run can hold your credentials. If you keep it with `1`, delete it after use. |
| `PI_SUBAGENT_LIVE_LOCK_PATH` | Scripts that need the Herdr app | The file that stops two scripts from running at once. Default: one per user in the temporary folder. |
| `PI_SUBAGENT_LIVE_EVIDENCE_DIR` | `test:e2e-live-background-parent`, `test:e2e-live-interrupt`, `test:e2e-live-bash-move`, `test:e2e-live-status`, `test:e2e-live-idle-alert`, `test:e2e-live-limits`, `test:live-herdr-wait-answer`, `test:live-herdr-interrupt`, `test:live-herdr-limits`, `test:live-herdr-status` | A folder for the session files and a `summary.json` per scenario |
| `PI_SUBAGENT_LIVE_HOLD_LIMIT_MS` | `test:e2e-live-background-parent`, `test:e2e-live-interrupt`, `test:e2e-live-status` | How long a child's test tool waits before it gives up. Default: 150000 milliseconds. |
| `PI_SUBAGENT_LIVE_STATUS_JOB_SECONDS` | `test:e2e-live-status`, `test:live-herdr-status` | How long the child's first job prints. Default: 90 seconds. |
| `PI_SUBAGENT_LIVE_IDLE_LIMIT_SECONDS` | `test:e2e-live-idle-alert` | The time until an alert. Default: 60 seconds. |
| `PI_SUBAGENT_LIVE_BUILTIN_SCENARIOS` | `test:e2e-live-builtin-tools` | Scenarios, separated by commas: `V1`, `V2`, `V3`, `V4`, `V5a`, `V5b`, `V6`, `V7`, `S1`, `S2`. Default: all. |
| `PI_SUBAGENT_LIVE_CACHE_PROMPT_TOKENS` | `test:live-herdr-cache-warming` | The approximate size of the prompt in tokens. Default: 200000. Raise it for a cheap model, or nothing is kept cached. |
| `PI_SUBAGENT_LIVE_PI_WARMS_WAITS` | `test:live-herdr-cache-warming` | `1` checks instead that Pi and pi-subagents do not both pay to refresh the same prompt. |
| `PI_SUBAGENT_LIVE_REPO` | `test:e2e-live-busy-parent`, `test:e2e-live-child-role` | The checkout to measure. Default: this one. |
| `RUNS` | `test:e2e-live-busy-parent`, `test:e2e-live-child-role` | The number of runs, for each case in `test:e2e-live-child-role`. Default: 1. |
| `OUT` | `test:e2e-live-busy-parent`, `test:e2e-live-child-role` | A file that gets one line of JSON per run. Copies of the sessions go to a folder beside it. |
| `CELL` | `test:e2e-live-child-role` | Cases, separated by commas: `decision`, `decision-no-messaging`, `approval`, `approval-no-messaging`, `report`, `decision-fork`. Default: all. |
| `SLOW_CHECK_SECONDS` | `test:e2e-live-busy-parent` | How long the parent's command runs. Default: 90 seconds. |
| `SLOW_CHECK_FAIL` | `test:e2e-live-busy-parent` | `1` makes that command fail. |

### Compare two versions with a benchmark

Use `test:e2e-live-busy-parent` or `test:e2e-live-child-role`, with the same model on an unchanged checkout and on yours. This example pays for five runs of one case per checkout. Without `CELL` it pays for all six cases.

```bash
PI_SUBAGENT_LIVE_MODEL=provider/model RUNS=5 CELL=report PI_SUBAGENT_LIVE_REPO=../baseline OUT=/tmp/before.jsonl npm run test:e2e-live-child-role
PI_SUBAGENT_LIVE_MODEL=provider/model RUNS=5 CELL=report OUT=/tmp/after.jsonl npm run test:e2e-live-child-role
```

In the results of `test:e2e-live-child-role`, leave out lines with `"ok":false`. The `invalid` field gives the reason.

### Add a live script

Add one only when no test and no other live script can check the behavior. Follow `scripts/AGENTS.md`, give the script a `test:*` entry in `package.json`, and add it to this page.
