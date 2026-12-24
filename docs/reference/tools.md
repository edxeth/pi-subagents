# Tools and slash commands

pi-subagents gives the model tools to launch, message, and watch children, and gives you slash commands.

## Which sessions have the tools

A top-level session has these tools and commands only when pi-subagents finds an [agent definition](../agent-definitions.md) at startup. An enabled file in the `agents/` folder of the [agent dir](settings.md#agent-dir) counts, and so does any Markdown file in the project's `.pi/agents/`.

In the entries below, a child "can launch children" when its definition sets [`spawning`](frontmatter.md#launching-children-of-its-own) and it still has launch depth left.

These settings remove tools:

- `deny-tools` in the agent definition removes any of these tools from a child. See [child capabilities](../child-capabilities.md).
- Two [environment variables](environment-variables.md) turn off messaging and observation, and with them `subagent_message`, `subagent_wait_answer`, and `subagent_status`.

A codemode script can call `exec_command`. The model must call every other tool on this page directly.

## Tools

### `subagent`

Launches one child, or several children in one call. See [launching](../launching.md).

Available in the top-level session and in a child that can launch children.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `agent` | string | yes | Name of the agent definition to launch. |
| `name` | string | yes | Handle for the child: 2 to 4 lowercase words joined by hyphens, at most 32 characters. |
| `title` | string | yes | Human-readable session title, 3 to 8 words in sentence case. |
| `task` | string | yes | The task for the child. |
| `model` | string | no | Model for this launch, as `provider/model` or `provider/model:thinking`. |
| `thinking` | string | no | Thinking level for this launch. |
| `children` | array of objects | no | Several launches in one call. Changes which fields are required, as described below. |

The agent definition can restrict or ignore `model` and `thinking`. See `allowed-models` and `allow-model-override` in the [frontmatter reference](frontmatter.md).

```json
{
	"agent": "scout",
	"name": "auth-scout",
	"title": "Auth implementation map",
	"task": "List the files that implement login, with one line on each."
}
```

With `children`, each item takes `name`, `title`, `agent`, `task`, `model`, and `thinking`. The fields then work as follows:

| Field | At the top level | In an item |
| --- | --- | --- |
| `name`, `title` | Refused | Required |
| `agent` | Default for every item | Required when the top level has none |
| `task` | Shared text that every child gets first | Added after the shared text. Required when the top level has none |
| `model`, `thinking` | Default for every item | Replaces the default |

```json
{
	"agent": "reviewer",
	"task": "Review the uncommitted changes. Report bugs only.",
	"children": [
		{ "name": "api-reviewer", "title": "API change review", "task": "Cover src/api." },
		{ "name": "ui-reviewer", "title": "UI change review", "task": "Cover src/ui." }
	]
}
```

### `subagent_resume`

Starts an ended child session again with its saved context. See [launching](../launching.md).

Available in the top-level session and in a child that can launch children.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `sessionFile` | string | yes | Session file path from the child's result. |
| `task` | string | no | The next instruction for the child. |
| `model` | string | no | Model for the resumed child, in the same form as for `subagent`. |
| `thinking` | string | no | Thinking level for the resumed child. |
| `name` | string | no | Label for a session that records no name. |
| `agent` | string | no | Agent name to show for a session that records none. The child does not get the settings of that definition, and `model` and `thinking` have no effect on such a session. |
| `mode` | `background` or `interactive` | no | Mode for a session that records none. Default: `interactive`. |

```json
{
	"sessionFile": "/path/from/the/result.jsonl",
	"task": "Also check the password reset flow."
}
```

### `subagent_kill`

Stops one of the session's own running children. See [launching](../launching.md).

Available in the top-level session and in a child that can launch children.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `id` | string | yes | Id or name of the child. Use the id when several running children share a name. |

```json
{ "id": "auth-scout" }
```

### `subagent_message`

Sends a short text message to another running session of the same tree. A tree is a top-level session and all sessions below it. See [messaging](../messaging.md).

Available in the top-level session and in every child, except these children:

- a child whose definition sets `message-to: none`
- an attempt of an [LLM-as-a-verifier](../llm-as-a-verifier.md) launch

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `to` | string | yes | The receiver, in one of the forms below. |
| `message` | string | yes | Plain text. |
| `kind` | string | no | One of the kinds below. Default: `note`. |
| `reply_to` | string | no | Id of the message that this one answers. |

`to` takes one of these forms:

| Form | Example |
| --- | --- |
| The parent or the top-level session | `parent`, `root` |
| A member id | the id from the launch result |
| A name that is unique in the tree | `auth-scout` |
| A tree path | `root/auth-scout/fixer` |
| A group by relation | `all`, `children`, `siblings`, `ancestors`, `descendants` |
| A group by relation and agent | `children:reviewer` |
| A list of [selectors](frontmatter.md#message-selectors) | `children, -children:reviewer` |

The last three forms reach every running member that matches and that you can reach. They take only the kinds `note` and `request`, without `reply_to`. The result has one receipt for each receiver.

The [message rules](../messaging.md#choose-who-may-message-whom) decide which members you can reach.

| Kind | Who may send it | Effect |
| --- | --- | --- |
| `note` | Any member, to a member it can reach | The receiver reads it at its next step. It wakes an idle receiver only when that receiver is your parent, or when the note answers your child's open question. |
| `request` | Any member, to a member it can reach | Like a note, and it also wakes an idle receiver. |
| `question` | A child, to its own parent | Asks for an answer that you cannot finish without. One question can be open at a time. |
| `interrupt` | A parent, to its own child | Stops the child's running call. The child goes on with your message. |
| `background` | A parent, to its own child | Moves the child's running `bash` call to a [background job](../background-jobs.md). |

```json
{
	"to": "auth-scout",
	"message": "Skip src/legacy. It is deleted on this branch.",
	"kind": "request"
}
```

### `subagent_wait_answer`

Waits until the parent answers the child's open question. See [messaging](../messaging.md).

Available in a background child that has `subagent_message` and whose `message-to` rule allows its parent. An interactive child ends its turn instead, and the answer starts its next turn.

It takes no parameters.

```json
{}
```

### `subagent_status`

Shows what running children, and the sessions below them, are doing. See [observing children](../observing.md).

Available in the top-level session and in a child that can launch children.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `who` | string | no | The member to look at, by id, unique name, or tree path. Required with every other parameter. |
| `steps` | string | no | Range of steps to list: `"120-140"`, `"-20"` for the last 20, or `"130-"` for 130 onward. |
| `search` | string | no | JavaScript regular expression. Start it with `(?i)` to ignore case. |
| `open` | string | no | One step number, such as `"138"` or `"141.2"`, or one background job id, such as `"j-3f2a"`. |
| `context` | integer, 0 to 20 | no | Lines to show around each match. Needs `open` and `search`. Default: 0. |
| `cursor` | string | no | Continues an opened step or job from the cursor in an earlier result. Needs `open`. |
| `export` | boolean | no | `true` writes the member's transcript to a file and returns its path. Goes with `who` alone. |

Each call returns one view:

| Arguments | View |
| --- | --- |
| none | One line for each running member below the session, at most 20 |
| `who` | Summary of one member: its state, running call, background jobs, context use, last failure, and last reply |
| `who` with `steps`, `search`, or both | List of steps |
| `who` with `open` | One step with its arguments and output, or one job with its command and log |
| `who` with `open` and `search` | Matching lines of that step or job |
| `who` with `export` | Path of the exported transcript |

A call returns at most 50 KB. All calls in one run of the calling session return at most 100 KB together. After that, a call returns only the list of running members until the next run.

```json
{ "who": "auth-scout", "steps": "-20" }
```

### `exec_command`

Starts a shell command as a background job, shows jobs, or stops one. See [background jobs](../background-jobs.md).

Available in these sessions:

- the top-level session, except in [orchestrator mode](../orchestrator-mode.md)
- a child that can launch children, also when its `tools` field does not name `exec_command`
- any other child whose `tools` field names `exec_command` or `+exec_command`. A pattern such as `exec_*` does not count.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `action` | `start`, `status`, or `stop` | yes | What to do. |
| `title` | string | for `start` | What runs and what it is for, on one line of at most 80 characters. |
| `command` | string | for `start` | Shell command to run in the session's working directory. |
| `timeout` | integer, at least 1 | no | For `start`: seconds after which the job is stopped. Default: no limit. |
| `id` | string | for `stop` | Job id that `start` returned. `status` without it lists every job of the session. |
| `tail` | integer, 1 to 200 | no | For `status`: number of log lines to show from the end. Default: 20. |

```json
{
	"action": "start",
	"title": "Login server for the browser tests",
	"command": "npm run dev",
	"timeout": 1800
}
```

### `subagent_done`

Ends a child that does not end by itself. No child gets this tool. Do not name it in an agent definition or a task.

## Slash commands

`/subagents` and `/jobs` also have [keyboard shortcuts](settings.md).

| Command | What it does | Where it works |
| --- | --- | --- |
| `/subagents` | Opens a view of running children, completed children, and agent definitions. In a top-level session it also has the switch for [orchestrator mode](../orchestrator-mode.md). See [observing children](../observing.md). | Any session that loads pi-subagents |
| `/jobs` | Opens a view of the [background jobs](../background-jobs.md) of this session and of the running sessions below it. | Any session that loads pi-subagents |
| `/swarm <task>` | Starts a [swarm](../swarm-mode.md) for the task. When a swarm is active, gives the task to that swarm. | A saved top-level session outside orchestrator mode |
| `/swarm stop` | Turns swarm mode off. Running children keep running. | Top-level session |
| `/swarm` | Shows whether a swarm is active, the path of its board, and the usage line. | Top-level session |
| `/auto-exit` | Turns [auto-exit](../launching.md) on again after you typed in the child or pressed Escape there. The child closes after its next response. | An interactive child that has auto-exit |
