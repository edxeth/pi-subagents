# Frontmatter reference

Frontmatter is the block of fields between the `---` lines at the top of an [agent definition](../agent-definitions.md).

## Format

The frontmatter is not full YAML. Follow these rules:

- The file starts with `---` on its first line and uses LF line endings. Without a readable block, the file is not an agent.
- Each field is one unindented `key: value` line. Only `env` and `deny-env` also accept a `|` block.
- A `description` written as a `|` or `>` block loses its text.
- Lists are comma-separated on one line. Brackets and `- item` lists do not work.
- Everything after the colon is the value. Do not add a comment after it, and do not quote it. Only `description` drops surrounding quotes.
- When a field appears twice, the first line counts. A second `message-to` or `message-from` line is an error.
- An unknown field is ignored without a warning. An unknown name that starts with `message` or `observ` is an error.

For a boolean field, write `true` or `false`. Any other value counts as `false`, so `async: yes` means `async: false`. Three fields differ. Only `false` turns `enabled` off, and `worktree` and `llm-as-a-verifier` reject other values.

## Identity and visibility

See [Agent definitions](../agent-definitions.md).

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `name` | Text | File name without `.md` | The exact name that a launch uses. It cannot be a [message selector](#message-selectors) keyword. |
| `description` | One line of text | Unset | Tells the parent when to use the agent. An agent without it is missing from the roster. |
| `enabled` | Boolean | `true` | `false` hides the agent and blocks its launch. A disabled project agent does not hide a global agent of the same name. |
| `visible-to` | `all`, or a list of agent names and `root` | `all` | Who may launch the agent. `root` is the top-level session. |

## Model

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `model` | `provider/model` or `provider/model:thinking` | The parent's model | The model the child runs. A thinking suffix here wins over `thinking` and over a `thinking` launch parameter. |
| `thinking` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | The parent's level | The child's thinking level. Set it here, not in `model`, when the parent may change only the level. |
| `allow-model-override` | Boolean | `true` | `false` makes a launch or resume ignore the parent's `model` and `thinking` parameters. |
| `allowed-models` | List of model refs | Unset, any model | The models the parent may choose, besides the agent's default. A ref with a thinking suffix allows only that level. |

## Launch and lifecycle

See [Launching](../launching.md).

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `mode` | `interactive`, `background` | `interactive` | Runs the child in a visible terminal or as a hidden process. A parent without a UI always uses `background`. |
| `async` | Boolean | `true` | `false` makes the parent wait for the child's result. |
| `auto-exit` | Boolean | `false` | `true` closes an interactive child when its task is done. Background children always exit. |
| `session-mode` | `standalone`, `lineage-only`, `fork` | `lineage-only` | `fork` starts the child with a copy of the parent's conversation. `lineage-only` only records the parent session, and `standalone` has no link to it. |
| `no-session` | Boolean | `false` | `true` deletes the child's session file at the end, so you cannot resume the child. The child does not get the parent's conversation, even with `session-mode: fork`. Set `session-mode: standalone` with it. |
| `parent-close-policy` | `terminate`, `continue` | `terminate` | Stops the child when the parent session exits, or lets it run on. |

## Prompt and task

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `system-prompt` | `append`, `replace` | Unset | Unset puts the agent body in the task. `append` adds the body to the child's system prompt, and `replace` uses it as the base system prompt. |
| `inherit-append-system` | Boolean | `false` | `true` loads `APPEND_SYSTEM.md` from the child's [agent dir](settings.md#agent-dir). |
| `no-context-files` | Boolean | `false` | `true` starts the child without context files such as `AGENTS.md` and `CLAUDE.md`. |
| `task-expansion` | `shell` | Unset | Runs the [shell placeholders](#shell-placeholders) in the task before the child starts. |

### Shell placeholders

With `task-expansion: shell`, the parent process replaces each placeholder in the launch task with the command's output. The commands run in the child's working directory, in order, for at most 30 seconds each. In a command, `$PI_WORKSPACE` holds the path of that directory. Leave the field unset unless you trust every task to run commands on your machine.

An inline placeholder is `!` followed by a command in backticks. A block placeholder is a code fence that opens with ```` ```! ````. Placeholders inside other code fences stay as text.

````md
Review the change on branch !`git branch --show-current`.

```!
git diff --stat
```
````

## Tools, extensions, and skills

See [Child capabilities](../child-capabilities.md).

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `tools` | `all`, `none`, a list of tool names and `*` patterns, or a list of only `+name` and `-name` entries | `all` | Which tools the child has. `none` removes Pi's built-in tools and keeps extension tools. The `+` and `-` entries change Pi's default selection. |
| `deny-tools` | List of tool names and `*` patterns | Unset | Removes tools after every other selection. |
| `extensions` | `all`, `none`, or a list of paths and package sources | `all` | Which extensions the child loads. [Relative paths](#relative-paths) do not start at the folder of the agent definition. |
| `skills` | `all`, `none`, or a list of skill names | `all` | Which skills the child can use. `@project` in a list adds the project's skills. `name=auto` shows a listed skill to the child's model, and `name=manual` hides it. |
| `inject-skills` | `none`, or a list of skill names | Unset | Puts the full text of these skills before the task. `skills` must allow each one. |

## Launching children of its own

See [Child capabilities](../child-capabilities.md).

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `spawning` | `true`, `false`, or a list of agent names | `false` | Lets the child launch any agent, none, or only the listed ones. |
| `spawn-depth` | Whole number from 1 | `1` | How many levels of children may run below this child. Each level gets at least one less than the level above. |
| `spawn-width` | Whole number from 1 | `16` | How many children this child may run at once. A value above 16 has no effect. |

## Messages

See [Messaging](../messaging.md).

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `message-to` | `none`, or a list of [selectors](#message-selectors) | `parent, children` | Whom the agent may message. `none` removes its `subagent_message` tool. |
| `message-from` | `none`, or a list of [selectors](#message-selectors) | `parent, children` | Who may message the agent. |
| `reply-deadline` | Whole seconds from 1 | `600` | How long the child may wait for the parent's answer to a question. |

### Message selectors

A message passes only when the sender's `message-to` and the receiver's `message-from` both allow it. Selectors are relative to the agent that sets the field.

| Selector | Matches |
| --- | --- |
| `all` | Every other member of the subagent tree |
| `root` | The top-level session |
| `parent`, `children`, `siblings`, `ancestors`, `descendants` | The members in that relation |
| An agent name | Every member launched from that agent |
| `relation:agent`, such as `children:scout` | The members in that relation launched from that agent |
| `-selector`, such as `-siblings:worker` | Excludes the members that the selector matches |

An exclusion always wins. A list with only exclusions narrows the default `parent, children`.

```yaml
message-to: parent, siblings:reviewer
message-from: all, -siblings:worker
```

## Limits and alerts

See [Limits](../limits.md) for time and context limits, and [Observing children](../observing.md) for alerts.

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `timeout` | Whole seconds from 1 | No limit | Stops the child when its run reaches this time. |
| `idle-timeout` | Whole seconds from 1 | No limit | Stops the child after this long without output. |
| `timeout-warn-threshold` | `true`, `false`, or a percentage from `1%` to `99%` | `false` | At this share of a time limit, interrupts the child so that it writes its report. `true` means `80%`. It needs `timeout` or `idle-timeout`. |
| `on-timeout` | `report`, `block-resume` | `report` | `block-resume` refuses to resume a child that a time limit stopped. |
| `context-warn-threshold` | `off`, or a percentage from `1%` to `99%` | `off` | Tells the child to wrap up when its context window is this full. Two more warnings follow. |
| `context-warn-step` | A percentage from `1%` to `99%` | `5%` | The gap between two context warnings. |
| `report-context-usage` | Boolean | `true` | `false` leaves the child's final context use out of its result. |
| `idle-alert` | Whole seconds from 1, or `off` | `PI_SUBAGENT_IDLE_ALERT`, else `600` | How long the child may be silent inside a tool call, or only wait for its background jobs, before the parent gets an alert. The alert stops nothing. |

## Folder, trust, and environment

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `cwd` | Path | The parent's working directory | Where the child runs. See [relative paths](#relative-paths). `~` is not expanded. |
| `worktree` | `true`, `false` | On when `PI_SUBAGENT_WORKTREE=1`, else off | `true` runs the child in its own Git worktree. See [Worktrees](../worktrees.md). |
| `trust-project` | Boolean | `false` | `true` lets an interactive child load the project's Pi settings, extensions, and skills. Background children ignore it. |
| `env` | `KEY=VALUE`, or a `\|` block with one per line | Unset | Sets environment variables for the child. A `PI_CODING_AGENT_DIR` entry gives the child another agent dir. |
| `deny-env` | Names and `*` patterns, in a list or a `\|` block | Unset | Variables that the child does not inherit from the parent. It does not remove variables that `env` sets. |
| `flags` | Command-line flags | Unset | Flags for the child's `pi` command. They come last, so they can override what other fields set. |

```yaml
env: |
	PI_CODING_AGENT_DIR=~/.pi-scout/agent
	REGIONS=eu,us
deny-env: AWS_*, GITHUB_TOKEN
```

Without `deny-env`, a child inherits every environment variable of the parent, API keys included. Values in `env` are taken as written, quotes included. Only `PI_CODING_AGENT_DIR` expands `~/`.

### Relative paths

A relative path in `cwd` or `extensions` starts at a folder that depends on where the agent definition is:

- For a global agent, it starts at the [agent dir](settings.md#agent-dir).
- For a project agent, it starts at the project folder.

## LLM-as-a-verifier

See [LLM-as-a-verifier](../llm-as-a-verifier.md).

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `llm-as-a-verifier` | `true`, `false` | `false` | `true` runs several attempts per launch, and a verifier model picks one. |
| `llm-as-a-verifier-candidates` | Whole number from 2 | `PI_SUBAGENT_LLM_VERIFIER_CANDIDATES`, else `3` | How many attempts one launch runs. Each attempt counts toward the parent's limit of children at once. |
| `llm-as-a-verifier-model` | A verifier profile name, or `provider/model` with an optional `:off`, `:low`, `:high`, or `:max` | The `default` profile | The model that judges the attempts. |
| `llm-as-a-verifier-criteria` | `generic`, `code-change`, `research`, the name of your own criteria file, or a path | `generic` | What the verifier judges by. A relative path starts at the parent's working directory. |

With `llm-as-a-verifier: true`, these fields change:

- `mode`, `worktree`, `auto-exit`, and `parent-close-policy` have no effect. Attempts always run in the background, each in its own worktree, and continue when the parent exits.
- `timeout` and `idle-timeout` do not stop an attempt.
- `spawning`, `message-to`, and `message-from` have no effect. An attempt can neither launch children nor exchange messages.
- `no-session: true` makes the launch fail, because the verifier reads the saved sessions.

## Bad values

### Values that fail the load

One bad value in one enabled agent definition stops every agent from loading. No agent launches until you fix the file that the error names. Disabled agents are not checked.

| Field | Fails the load when |
| --- | --- |
| `name` | It is a message selector keyword, such as `parent` or `all` |
| `timeout`, `idle-timeout`, `reply-deadline`, `spawn-depth`, `spawn-width` | It is not a whole number from 1. `10m` and an empty value fail. |
| `idle-alert` | It is neither a whole number from 1 nor `off` |
| `on-timeout`, `worktree`, `llm-as-a-verifier` | It is not one of the listed values |
| `llm-as-a-verifier-candidates` | It is not a whole number from 2 |
| `llm-as-a-verifier-model` | It is empty, or has an unsupported thinking suffix such as `:medium` |
| `llm-as-a-verifier-criteria` | It is empty |
| `spawning` | The list contains `root`, `all`, `true`, or `false` |
| `visible-to` | The list combines `all` with other names |
| `message-to`, `message-from` | It is empty, has an empty entry, combines `none` with other selectors, or names an unknown agent |

### Values that fail the launch

These values load, but each launch of the agent fails:

- `tools` that mixes plain names with `+name` or `-name` entries, or that has a `*` pattern in such an entry
- `extensions` set to `off`, `false`, or `[]`
- `skills` or `inject-skills` with an unknown skill, or with `all` or `none` inside a list
- `skills` with a mark other than `=auto` or `=manual`, a mark on `@project`, or an `@` name other than `@project`
- `inject-skills` set to `all`, with `@project` or a mark, or with a skill that `skills` does not allow
- `env` with a line that has no `=`
- `flags` with an unclosed quote
- `llm-as-a-verifier-model` or `llm-as-a-verifier-criteria` that names a missing profile or file

### Values that are ignored

A bad value in these fields gives no message and has the same effect as no value:

- `mode`, `session-mode`, `system-prompt`, `parent-close-policy`, and `task-expansion`. For example, `mode: "background"` with quotes gives an interactive agent.
- `timeout-warn-threshold` and `context-warn-threshold`. The warning is then off.
- `context-warn-step`. The step is then `5%`.
