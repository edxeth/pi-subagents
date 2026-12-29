# Environment variables

Set a variable when you start Pi to change a default for that session:

```bash
PI_SUBAGENT_MAX_SPAWN_WIDTH=32 pi
```

Children inherit the variables, unless a table says otherwise. To change them for one agent, use the fields `env` and `deny-env` from [Agent definition fields](frontmatter.md). Where a table gives only the value `1`, any other value has no effect.

## Folders

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `PI_CODING_AGENT_DIR` | Folder | `~/.pi/agent` | Pi's own folder, which also holds the agents that you can use in every project, and `pi-subagents.json`. |
| `PI_SUBAGENT_CACHE_DIR` | Folder outside your repository | `~/.pi/agent/cache/pi-subagents` | Where pi-subagents keeps its working files. [Settings and files](settings.md#files) says which ones you can delete. |
| `PI_SUBAGENT_WORKTREE_DIR` | Folder outside your repository | `worktrees` in `PI_SUBAGENT_CACHE_DIR` | Where the worktrees of children are. |
| `PI_JOB_LOG_TEMP_ROOT` | Folder that only you can open (permissions `700`) | `pi-jobs-<your user id>` in the system's temporary folder | Where the output of background jobs is. |

## Launching

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `PI_SUBAGENT_PI_COMMAND` | Command, such as `/opt/bin/my-wrapper pi` | The Pi that you started | Your own command for starting and resuming children. It must pass all arguments that follow it to Pi. Write full paths. Put quotes inside the value around a path with spaces: `"'/my tools/wrapper' pi"`. |
| `PI_SUBAGENT_WORKTREE` | `1` | Off | Gives each child its own worktree. An agent's `worktree` field takes precedence. |
| `PI_SUBAGENT_ENV_DENY` | Variable names, separated by commas | None | Keeps these variables of your session from every child. `*` matches any text, as in `AWS_*,NPM_TOKEN`. |
| `PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN` | `1` | Off | By default, the parent stops after it launches children, and goes on when a report or your next message arrives. `1` lets it go on at once. |
| `PI_SUBAGENT_DISABLE_DURABLE_TURN` | `1` | Off | By default, a `pi -p` parent can go on while its children run. `1` makes it wait for them at each launch. |
| `PI_SUBAGENT_DISABLE_SESSION_TITLES` | `1` | Off | Leaves the sessions of children without a title. |
| `PI_ORCHESTRATOR_MODE` | `1` or `0` | `orchestratorDefault` in `pi-subagents.json` | `1` starts new conversations in orchestrator mode, where the parent delegates all work. `0` starts them without it. Children ignore it. |

## Number of children

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `PI_SUBAGENT_MAX_SPAWN_WIDTH` | `1` to `256` | `16` | How many children your session can run at once. Each child's own limit stays at 16. |
| `PI_SUBAGENT_SPAWN_WIDTH` | Whole number, `0` or more | None | Lowers how many children any session can run at once. An invalid value is ignored. |
| `PI_SUBAGENT_SPAWN_DEPTH` | Whole number, `0` or more | None | Lowers how many levels of children can run below a child. `0` stops children from launching any. An invalid value is ignored. |

## Messages, alerts, and background jobs

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `PI_SUBAGENT_DISABLE_MESSAGING` | `1` | Off | Turns off messages between a parent and its running children. |
| `PI_SUBAGENT_DISABLE_OBSERVATION` | `1` | Off | Turns off a parent's checks on its running children, and all alerts about them. Time limits still work. |
| `PI_SUBAGENT_IDLE_ALERT` | Whole seconds, or `off` | `600` | How long a child can show no activity before its parent gets an alert. An invalid value such as `10m` also turns the alerts off. An agent's `idle-alert` field takes precedence. Neither one turns off the alert about a child that no longer reacts to its `idle-timeout`. |
| `PI_SUBAGENT_DISABLE_SESSION_BASH` | `1` | Off | A command that runs in your session can no longer move to the background. Children ignore it. |

## Herdr

These variables apply to interactive children.

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `PI_SUBAGENT_HERDR_PLACEMENT` | `auto`, `tab`, `same-tab`, or `grouped` | `auto` | `auto` opens a child beside the parent while there is room, then in its own tab. `grouped` also starts beside the parent, then uses a tab that children share. `tab` opens each child in its own tab. `same-tab` keeps every child in the parent's tab. |
| `PI_SUBAGENT_HERDR_MIN_COLUMNS` | Whole number, `1` or more | `50` | The fewest columns that each half of a split pane keeps, with `auto` and `grouped`. |
| `PI_SUBAGENT_HERDR_MIN_ROWS` | Whole number, `1` or more | `12` | The fewest rows of a pane that can be split, with `auto` and `grouped`. |
| `PI_SUBAGENT_SHELL_READY_DELAY_MS` | Milliseconds | `500` | How long a new pane waits for your shell before it starts the child. Raise it when the pane opens but the child does not start. |

## Several attempts

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `PI_SUBAGENT_LLM_VERIFIER_CANDIDATES` | Whole number, `2` or more | `3` | How many attempts run. An agent's `llm-as-a-verifier-candidates` field takes precedence. |
| `PI_SUBAGENT_LLM_VERIFIER_VENV` | Folder used for nothing else | `~/.pi/agent/cache/pi-subagents/llm-verifier` | Where the verifier's Python packages are installed. pi-subagents can delete a `venv` folder that is already there. |
| `PI_SUBAGENT_SUPERVISOR_RUNTIME` | Path of `bun`, or of `node` 22.18 or later in the 22 series, or 23.6 or later | Automatic | Set it when a launch fails with `Cannot find a runtime`. |
| `DEEPSEEK_API_KEY` | API key | None | The API key for a verifier model of the provider `deepseek`. |
| `VERTEX_API_KEY` | API key | None | The API key for a verifier model of the provider `gemini`. |
| `OPENAI_BASE_URL`, `OPENAI_API_KEY` | Address and API key | None | The server for a verifier model of any other provider that Pi does not know. The API key is optional. [Verifier models](verifier-models.md) lists what takes precedence. |
