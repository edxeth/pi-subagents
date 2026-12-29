# Agent definition fields

Use these fields to set what a child can do and how it runs. Put them between two `---` lines, above the agent's instructions.

## Format

```markdown
---
name: test-runner
description: Runs the test suite and reports each failure
mode: background
tools: read, bash
timeout: 900
---

Run the tests. Report each failure with its file and line. Do not fix anything.
```

The block looks like YAML but follows stricter rules:

- Put `---` on the first line and save the file with Unix line endings (LF). Otherwise Pi does not find the agent.
- Write each field once, as one `key: value` line without indentation. Only `env` and `deny-env` can span lines, in a `|` block.
- Separate list items with commas, without brackets. A list of `- item` lines does not work: `tools` written that way restricts nothing.
- Do not put quotes around a value or a comment after it. Both become part of the value. Only a `description` may have quotes around it.
- For a true or false field, write `true` or `false`. `async: yes` means `false`.
- Check the spelling of field names. Most unknown names are ignored without a message.

## Name and visibility

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `name` | Text | File name without `.md` | The name you use to launch the agent. It cannot be `none` or one of the group names under [Message recipients](#message-recipients), such as `parent`. |
| `description` | One line of text | Not set | Tells the parent when to use the agent. Without it, the parent does not see the agent. |
| `enabled` | `true`, `false` | `true` | `false` hides the agent and blocks its launch. |
| `visible-to` | `all`, or a list of agent names and `root` | `all` | Who may launch the agent. `root` is the session that you started. |

## Model

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `model` | `provider/model` or `provider/model:level` | The parent's model | The child's model. A level after the colon sets how much the model reasons, and wins over `thinking`. |
| `thinking` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | The parent's level | How much the model reasons. Set the level here, not in `model`, if the parent may change it at launch. |
| `allow-model-override` | `true`, `false` | `true` | `false` ignores a model or level that the parent asks for. |
| `allowed-models` | List of `provider/model` or `provider/model:level` | Any model | The other models that the parent may choose. An entry with a level allows only that level. List the agent's own model too if the parent may choose another level for it. |

## Start and end

Guide: [Launch and resume children](../launching.md)

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `mode` | `interactive`, `background` | `interactive` | `interactive` opens a pane in the Herdr app, where you can type to the child. `background` opens no pane. With `pi -p`, every child runs in the background. |
| `async` | `true`, `false` | `true` | `false` makes the parent wait for the child's report. |
| `auto-exit` | `true`, `false` | `false` | `true` closes an interactive child when its task is done. A resumed child closes unless you set `false`. Background children always close. |
| `session-mode` | `lineage-only`, `fork`, `standalone` | `lineage-only` | `lineage-only` links the child's session to the parent's without copying the conversation. `fork` copies it. `standalone` does neither, and is the only choice with `pi --no-session`. |
| `no-session` | `true`, `false` | `false` | `true` deletes the child's session when it ends. You cannot resume the child, and you can lose part or all of its report, so have it write the result to a file. Set `mode: background`, because an interactive child then returns no report. Also set `session-mode: standalone`, or the child can get the parent's conversation. |
| `parent-close-policy` | `terminate`, `continue` | `terminate` | Whether the child stops or keeps running when the parent session closes. |

## Prompt and task

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `system-prompt` | `append`, `replace` | Not set | `append` adds the agent's body to the system prompt, the instructions that Pi gives the child before the task. `replace` uses the body instead of Pi's system prompt. When not set, the body goes in front of the task. |
| `inherit-append-system` | `true`, `false` | `false` | `true` adds your `~/.pi/agent/APPEND_SYSTEM.md` to the child's system prompt. |
| `no-context-files` | `true`, `false` | `false` | `true` starts the child without files such as `AGENTS.md` and `CLAUDE.md`. |
| `task-expansion` | `shell` | Not set | Runs the [commands in a task](#commands-in-a-task) and puts their output in the task. |

### Commands in a task

Set `task-expansion: shell` only when you trust every task, because the parent writes the tasks. The commands run on your machine before the child starts, with all of the parent's environment variables. They can change your files even when the child has its own worktree.

Write the command in your prompt, and tell the parent to copy it into the task unchanged. One command is `` !`command` ``, after a space or at the start of a line. For several lines, open a code fence with ```` ```! ````. A task can use both:

````md
Review the change on branch !`git branch --show-current`.

```!
git diff --stat
```
````

At launch, the commands run in the agent's `cwd`, or in the parent's folder when `cwd` is not set. Each command has 30 seconds.

## Tools, extensions, and skills

Guide: [Choose what a child can use](../child-capabilities.md)

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `tools` | `all`, `none`, a list of names and `*` patterns, or a list of only `+name` and `-name` entries | `all` | The child's tools. `all` keeps Pi's default tools and the tools from extensions. `none` removes Pi's built-in tools and keeps those from extensions. `+name` and `-name` change Pi's default selection. |
| `deny-tools` | List of names and `*` patterns | Not set | Takes these tools away, even when `tools` lists them. |
| `extensions` | `all`, `none`, or a list of paths and `npm:` or `git:` sources | `all` | The extensions that the child loads. A relative path starts at the same folder as for `cwd`. |
| `skills` | `all`, `none`, or a list of skill names and `@project` | `all` | The skills that the child can use. `@project` stands for the project's skills, which `all` leaves out unless the child trusts the project. In a list, `name=manual` hides a skill from the model and `name=auto` shows it. An extension can still add its own skills. |
| `inject-skills` | `none`, or a list of skill names | Not set | Puts the full text of these skills in front of the task. `skills` must allow each one. |

## Children of a child

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `spawning` | `true`, `false`, or a list of agent names | `false` | Whether the child may launch any agent, none, or only the listed ones. |
| `spawn-depth` | Whole number, 1 or more | `1` | How many levels of children may run below this child. With `1`, its children cannot launch any. |
| `spawn-width` | Whole number, 1 or more | `16` | How many children this child may run at once. Its own children cannot get a higher limit. A value above 16 has no effect. |

## Messages

Guide: [Talk to a running child](../messaging.md)

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `message-to` | `none`, or a list of [recipients](#message-recipients) | `parent, children` | Whom the agent may message. With `none`, it cannot ask its parent a question either. |
| `message-from` | `none`, or a list of [recipients](#message-recipients) | `parent, children` | Who may message the agent. |
| `reply-deadline` | Whole seconds, 1 or more | `600` | How long the child may wait for its parent's answer to a question. |

### Message recipients

The sender's `message-to` must allow the receiver, and the receiver's `message-from` must allow the sender. Write each list from the view of the agent that you define.

| Value | Which sessions match |
| --- | --- |
| `parent`, `children` | The session that launched the agent, and the children that the agent launches |
| `siblings` | Other children of the same parent |
| `ancestors`, `descendants` | `ancestors` is its parent, the parent's parent, and so on. `descendants` is its children, their children, and so on. |
| `root` | The session that you started |
| `all` | The session that you started and every child below it |
| `scout` | Every child launched from the agent `scout` |
| `children:scout` | Only its own children launched from `scout`. `parent`, `siblings`, `ancestors`, and `descendants` work the same way. |
| `-siblings:worker` | Leaves out other children of the same parent that were launched from `worker`, even when another entry includes them |

A list with only `-` entries starts from `parent, children`. Every agent that you name must exist.

## Limits and alerts

Guides: [Limit a child's time and context](../limits.md), [See what your children are doing](../observing.md)

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `timeout` | Whole seconds, 1 or more | No limit | Ends the child's run after this long, waits included. For the last 2 minutes, or the last fifth of a limit under 10 minutes, the child can only write its report. |
| `idle-timeout` | Whole seconds, 1 or more | No limit | Wakes the child after this long without activity. A silent `bash` command moves to the background, and any other silent action is cancelled. The child is stopped only if it then shows [no sign of life](../limits.md#when-a-child-is-frozen) for a second limit. Does not limit how long a busy child works. |
| `timeout-warn-threshold` | `true`, `false`, or `1%` to `99%` | `80%` | Needs `timeout`. At this share of it, tells the child how much time is left. Stops nothing. No message comes if the time for the report starts first, as it does at `80%` of a limit of 10 minutes or less. `true` means `80%`, and `false` turns the message off. |
| `on-timeout` | `report`, `block-resume` | `report` | With `block-resume`, the parent cannot resume a child that a limit stopped, or one that ended in the time that `timeout` keeps for its report. |
| `context-warn-threshold` | `off`, or `1%` to `99%` | `off` | Tells the child to finish and report when its conversation fills this share of what the model can read at once. Up to two more warnings follow. |
| `context-warn-step` | `1%` to `99%` | `5%` | Percentage points between two of these warnings. |
| `report-context-usage` | `true`, `false` | `true` | `false` leaves the child's final context usage out of the report. |
| `idle-alert` | Whole seconds, 1 or more, or `off` | `600`. [Environment variables](environment-variables.md) can change it. | Alerts the parent when a command or other action gives no output for this long, or when the child only waits for its background jobs for this long. The child keeps running. `off` does not turn off the alert about a child that no longer reacts to its `idle-timeout`. |

## Folder, trust, and environment

A child inherits the parent's environment variables, API keys included, unless you exclude them with `deny-env`.

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `cwd` | Path without `~` | The parent's folder | The folder where the child runs. A relative path starts at `~/.pi/agent` for an agent stored there, and at the project folder for a project agent. |
| `worktree` | `true`, `false` | `false`. [Environment variables](environment-variables.md) can change it. | `true` gives the child its own folder and branch. Outside a Git repository, the child edits your files directly. Guide: [Give a child its own copy of the code](../worktrees.md) |
| `trust-project` | `true`, `false` | `false` | `true` lets the project's extensions run with your permissions in an interactive child. It also loads the project's Pi settings and skills. Background children ignore this field. |
| `env` | `KEY=VALUE`, or a `\|` block with one per line | Not set | Sets environment variables for the child. Quotes and `$HOME` stay as written. Set `PI_CODING_AGENT_DIR` here to give the child its own Pi folder. |
| `deny-env` | Names and `*` patterns, in a list or a `\|` block | Not set | The parent's variables that the child does not get. Variables from `env` stay. |
| `flags` | Options of the `pi` command | Not set | Options for the child's `pi` command. They can override other fields. Put quotes around an option value that has spaces. |

```yaml
env: |
  NODE_ENV=test
  REGIONS=eu,us
deny-env: AWS_*, GITHUB_TOKEN
```

## Several attempts

With these fields, one launch makes several attempts at the same task, and a second model picks the best. Guide: [Run several attempts and keep the best one](../llm-as-a-verifier.md)

The attempts run in the background, each in its own worktree. They keep running when the parent closes, and time limits do not stop them. An agent with `no-session: true` does not launch.

Ignored fields: `mode`, `worktree`, `auto-exit`, `parent-close-policy`, `timeout`, `idle-timeout`, `timeout-warn-threshold`, `on-timeout`, `spawning`, `message-to`, `message-from`

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `llm-as-a-verifier` | `true`, `false` | `false` | `true` makes each launch of the agent run several attempts. |
| `llm-as-a-verifier-candidates` | Whole number, 2 or more | `3`. [Environment variables](environment-variables.md) can change it. | The number of attempts. |
| `llm-as-a-verifier-model` | A profile name, or `provider/model` with an optional `:off`, `:low`, `:high`, or `:max` | The profile `default` | The model that compares the attempts. A profile is a file with its settings: [Verifier models](verifier-models.md) |
| `llm-as-a-verifier-criteria` | `generic`, `code-change`, `research`, the name of your own criteria file, or a path | `generic` | The criteria for comparing the attempts. A relative path starts at the parent's folder. |

## Wrong values

| Effect | Fields |
| --- | --- |
| Blocks new launches of every agent, until you fix the file that the error names | `name`, `visible-to`, `spawning`, `spawn-depth`, `spawn-width`, `message-to`, `message-from`, `reply-deadline`, `timeout`, `idle-timeout`, `timeout-warn-threshold`, `on-timeout`, `idle-alert`, `worktree`, and the `llm-as-a-verifier` fields |
| Blocks only this agent's launches, and the error says why | `tools`, `extensions`, `skills`, `inject-skills`, `env`, `flags`, and a verifier profile or criteria file that does not exist |
| Pi ignores the field without a message | `mode`, `session-mode`, `system-prompt`, `parent-close-policy`, `task-expansion`, `context-warn-threshold`, `context-warn-step` |

`spawning` and `visible-to` take a misspelled word as an agent name, and `tools` takes it as a tool name, without a message.

For example, `timeout: 10m` blocks new launches of every agent, and `mode: "background"` with quotes gives an interactive agent.
