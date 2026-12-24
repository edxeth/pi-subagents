# Environment variables

These environment variables change how pi-subagents behaves. Set them before you start Pi:

```bash
PI_SUBAGENT_MAX_SPAWN_WIDTH=32 pi
```

A child inherits the environment of the session that launches it, so a variable also applies to all children below that session unless its row says otherwise. An agent definition can set variables for its own child with `env` and remove inherited ones with `deny-env`. See [Frontmatter](frontmatter.md).

A switch whose only accepted value is `1` stays off with any other value.

## Folders

See [Files](settings.md#files) and [Worktrees](../worktrees.md).

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `PI_CODING_AGENT_DIR` | Folder | `~/.pi/agent` | Pi's [agent dir](settings.md#agent-dir). pi-subagents reads global agent definitions and [`pi-subagents.json`](settings.md) there. |
| `PI_SUBAGENT_CACHE_DIR` | Folder | `<agent dir>/cache/pi-subagents` | Replaces the [cache folder](settings.md#files). |
| `PI_SUBAGENT_WORKTREE_DIR` | Folder outside every checkout of the repository | `<cache folder>/worktrees` | Holds the child worktrees. Only the value of the top-level session counts. |
| `PI_JOB_LOG_TEMP_ROOT` | Folder that you own, not a link, with mode `700` | `<temp folder>/pi-jobs-<uid>` | Holds the logs of background jobs. |

## Launching

See [Launching](../launching.md) and [Worktrees](../worktrees.md).

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `PI_SUBAGENT_PI_COMMAND` | Command, with quotes around words that contain spaces | The Pi that runs the parent | Starts every child through this command. Pi's arguments follow it. |
| `PI_SUBAGENT_WORKTREE` | `1` | Off | Gives a child its own worktree when its agent definition has no `worktree` field. Does not apply to `llm-as-a-verifier` agents. |
| `PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN` | `1` | Off | Lets the parent's turn go on after it launches children that it does not wait for. |
| `PI_SUBAGENT_DISABLE_DURABLE_TURN` | `1` | Off | Makes a `pi -p` or `--mode json` parent wait for each child inside the tool call. |
| `PI_SUBAGENT_DISABLE_CHILD_CONTEXT_BOUNDARY` | `1` | Off | Leaves out the message that tells a `fork` child where the parent's conversation ends and its own task starts. |
| `PI_SUBAGENT_DISABLE_SESSION_TITLES` | `1` | Off | Stops pi-subagents from giving child sessions a title. |
| `PI_SUBAGENT_TRACE_LOG` | File path | Off | Appends launch events to this file, one JSON object per line. Use it to debug a launch. |

## What a child gets and may launch

See [Child capabilities](../child-capabilities.md).

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `PI_SUBAGENT_ENV_DENY` | Variable names, separated by commas, with `*` as a wildcard | None | Keeps these variables of the parent out of every child, in addition to the agent's `deny-env`. |
| `PI_SUBAGENT_MAX_SPAWN_WIDTH` | Whole number, `1` to `256` | `16` | How many children the top-level session may run at once. Children ignore it and stay at 16 or below. An invalid value blocks every launch and resume. |
| `PI_SUBAGENT_SPAWN_WIDTH` | Whole number, `0` or more | None | Lowers how many children any session may run at once. It never raises the limit. An invalid value is ignored. |
| `PI_SUBAGENT_SPAWN_DEPTH` | Whole number, `0` or more | None | Caps how many levels of children a child may launch below itself. `0` stops children from launching any. An invalid value is ignored. |

## Messages, observation, and jobs

See [Messaging](../messaging.md), [Observing](../observing.md), and [Background jobs](../background-jobs.md).

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `PI_SUBAGENT_DISABLE_MESSAGING` | `1` | Off | Removes `subagent_message` and turns off messages between running sessions. `subagent_status` then shows only direct children. |
| `PI_SUBAGENT_DISABLE_OBSERVATION` | `1` | Off | Removes `subagent_status` and the alerts about stuck children. |
| `PI_SUBAGENT_IDLE_ALERT` | Whole seconds, `0`, or `off` | `600` | How long a child may stay silent before its parent gets an alert. `0` and `off` turn these alerts off, and so does an invalid value. The agent's `idle-alert` field wins. |
| `PI_SUBAGENT_DISABLE_SESSION_BASH` | `1` | Off | Stops pi-subagents from replacing the session's `bash`. Running calls can then not move to the background. Children do not inherit it. |

## Orchestrator mode

See [Orchestrator mode](../orchestrator-mode.md).

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `PI_ORCHESTRATOR_MODE` | `1` or `0` | [`orchestratorDefault`](settings.md#pi-subagentsjson) | Turns orchestrator mode on or off for a session that has no saved mode yet. Any other value leaves the mode off. The interactive Pi shows an error, and `pi -p` shows nothing. Children ignore it. |

## Herdr

These variables apply to interactive children in the Herdr app. See [Herdr](../herdr.md).

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `PI_SUBAGENT_HERDR_PLACEMENT` | `auto`, `tab`, `same-tab`, or `grouped` | `auto` | Where a child opens. Any other value makes the launch fail. An agent can set its own value with `env`. |
| `PI_SUBAGENT_HERDR_MIN_COLUMNS` | Whole number above `0` | `50` | With `auto` and `grouped`, the fewest columns that each half of a split pane keeps. An invalid value is ignored. |
| `PI_SUBAGENT_HERDR_MIN_ROWS` | Whole number above `0` | `12` | With `auto` and `grouped`, the fewest rows that a pane needs before it is split. An invalid value is ignored. |
| `PI_SUBAGENT_SHELL_READY_DELAY_MS` | Milliseconds, `0` or more | `500` | How long pi-subagents waits for the shell in a new pane before it types the child's command. Raise it when a slow shell loses the command. |
| `HERDR_APP_HOME` | Folder | `~/.config/herdr-app` | Herdr's own folder. When it exists, pi-subagents treats the Herdr app as installed. |

## LLM-as-a-verifier

See [LLM-as-a-verifier](../llm-as-a-verifier.md).

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `PI_SUBAGENT_LLM_VERIFIER_CANDIDATES` | Whole number, `2` or more | `3` | How many attempts run when the agent definition has no `llm-as-a-verifier-candidates`. An invalid value makes the launch fail. |
| `PI_SUBAGENT_LLM_VERIFIER_VENV` | Folder | `<cache folder>/llm-verifier` | Where pi-subagents installs and reuses the verifier's Python environment. It deletes and reinstalls a `venv/` in this folder that it did not install itself. |
| `PI_SUBAGENT_SUPERVISOR_RUNTIME` | Command that runs a `.ts` file, such as `bun` | The runtime of Pi, else `bun` or `node` on `PATH` | Runs the process that supervises the attempts. Set it when a launch reports that it found no runtime. |
| `OPENAI_BASE_URL`, `OPENAI_API_KEY` | URL and key | None | Endpoint of the verifier model when Pi has no entry for its provider. The key is optional. |
| `DEEPSEEK_API_KEY` | Key | None | Key for a verifier model of the provider `deepseek`. |
| `VERTEX_API_KEY` | Key | None | Key for a verifier model of the provider `gemini`. |

## Variables that a child can read

pi-subagents sets one variable in every child that an extension or script may rely on.

| Variable | Value |
| --- | --- |
| `PI_SUBAGENT_SKILL_VISIBILITY` | The skills that the agent definition marks `=auto` or `=manual`, separated by commas. For `skills: release-notes=auto, tdd=manual` it is `release-notes=auto,tdd=manual`. It is empty when no skill has a mark. |

Every other `PI_SUBAGENT_*` variable that you find in a child is internal and can change in any version. Do not set one yourself.
