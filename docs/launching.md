# Launch and resume children

A child is a separate Pi session that a parent session launches from an [agent definition](agent-definitions.md).

## Launch a child

Ask for the agent by name in the parent session, for example "Use scout to find where the retry delay is set". The parent model then calls the `subagent` tool:

```json
{
	"agent": "scout",
	"name": "retry-scout",
	"title": "Retry delay location",
	"task": "Find where src/webhook.ts sets the retry delay. Report the file and line. Change nothing."
}
```

The agent definition makes two choices for every launch of that agent:

- `mode` decides where the child runs.
- `async` decides whether the parent waits for the child.

The parent model cannot change either choice in the call. For all parameters of the tool, see the [tools reference](reference/tools.md).

## Choose where the child runs

| `mode` | What you see | Use it for |
| --- | --- | --- |
| `interactive`, the default | The child opens in its own terminal in the Herdr app. You can read along and type to it. | Work that you want to follow or steer |
| `background` | No terminal opens. The child runs until its task is done. | Work that needs no person |

Interactive children need Pi to run in a Herdr app pane. Elsewhere, the [roster](agent-definitions.md#write-a-description-the-parent-can-act-on) leaves out interactive agents, and a launch of one fails. Set `mode: background` to use an agent without the Herdr app. [Herdr](herdr.md) covers the setup and where children open.

A parent without a UI, such as `pi -p`, runs every child in the background. This also applies when a background child launches its own children.

## Choose whether the parent waits

By default, the parent does not wait. Set `async: false` in the agent definition when the parent can do nothing useful before it has the result.

| `async` | What the parent gets from the call | When the report arrives |
| --- | --- | --- |
| `true`, the default | A confirmation with the child's id | Later, as a message that starts a new parent turn |
| `false` | The child's report | When the child ends |

After a launch that does not wait, the parent's turn ends if it called only `subagent` or `subagent_resume` in that step. You can type in the parent while the children run. To let the parent continue its turn instead, set [`PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN`](reference/environment-variables.md).

Pressing Escape in the parent does not stop an `async: false` child during its launch call. To stop a child, open `/subagents`, select it on the Running tab, and press `k`. The parent model can stop a child that it does not wait for with `subagent_kill`.

### Launch from `pi -p`

A parent in `pi -p` or `--mode json` also launches without waiting. Its process stays open until every child has reported, so one command can delegate and use the results:

```bash
pi -p "Use scout to find where the retry delay is set, then explain the code."
```

A parent in `--mode rpc` waits for every child. To make `pi -p` and `--mode json` wait too, set [`PI_SUBAGENT_DISABLE_DURABLE_TURN`](reference/environment-variables.md).

## Launch several children in one call

Put the launches in `children`. All of them start before the parent waits for any:

```json
{
	"agent": "reviewer",
	"task": "Review the retry policy in src/webhook.ts for double charges.",
	"children": [
		{ "name": "retry-delay-reviewer", "title": "Retry delay review", "task": "Look only at the delays." },
		{ "name": "retry-log-reviewer", "title": "Retry log review", "task": "Look only at the audit log." }
	]
}
```

Write what the children share once, at the top level:

- The top-level `task` goes to every child. An item's own `task` is added after it.
- The top-level `agent`, `model`, and `thinking` apply to each item that does not set its own.
- Every item needs its own `name` and `title`. A `name` or `title` at the top level makes the call fail.

If one item has no agent or no task, the call fails and no child starts.

If one child in the call has `async: false`, the parent waits for all of them. The same applies to separate `subagent` calls in one step. To keep the parent free, do not launch waiting and non-waiting agents together.

[Child capabilities](child-capabilities.md) covers the limit on children that run at the same time.

## Choose what the child knows

`session-mode` decides whether the child sees the parent's conversation:

| `session-mode` | The child sees the conversation | The child's session is linked to the parent's |
| --- | --- | --- |
| `lineage-only`, the default | No | Yes |
| `fork` | Yes, as a copy made at launch | Yes |
| `standalone` | No | No |

With `lineage-only` and `standalone`, the task must hold everything that the child needs: the goal, the files, the constraints, and the output you want.

Use `fork` when the child needs decisions or results from the conversation.

A parent that you started with `pi --no-session` can launch only `standalone` agents.

### Keep no session

Set `no-session: true` for a disposable child. Its session is deleted when it ends, so you cannot resume it:

```yaml
mode: background
session-mode: standalone
no-session: true
```

Set `mode: background`, because an interactive child without a session returns no report. Do not use `session-mode: fork`, because the child does not get the copy of the conversation.

Keep the report of such a child short. The parent gets at most the last 4,000 characters.

## Choose the model

A child runs on the parent's model unless its agent definition sets `model`. For one launch, name another model in your prompt:

```text
Use scout on anthropic/claude-haiku-5-5 to find where the retry delay is set.
```

The parent model then passes `model` in the call. It passes `thinking` when you name a thinking level.

To limit the choice, list the other models that a launch may use:

```yaml
model: anthropic/claude-sonnet-5-6
thinking: medium
allowed-models: anthropic/claude-haiku-5-5, anthropic/claude-opus-5-6:high
```

This agent can run on Sonnet at `medium`, on Haiku at any level, and on Opus at `high`. A launch with another choice fails.

Set `allow-model-override: false` when the agent must always use its own model. The launch then ignores `model` and `thinking` in the call.

A level in the agent's `model`, such as `provider/model:high`, wins over `thinking` in the call. See the [model fields](reference/frontmatter.md#model).

## When a child ends

A background child ends when it finishes its task. If it launched children or background jobs of its own, it first waits for them and handles their reports.

An interactive child stays open after its answer. The parent gets the report only when you quit Pi in the child. To let the child close by itself, set `auto-exit: true`:

```yaml
mode: interactive
auto-exit: true
```

If you type to such a child or press Escape in it, it stays open. Run `/auto-exit` in the child to let it close after its next answer.

A child can also end with a question to its parent. See [messaging](messaging.md). For children that run too long, see [limits](limits.md).

## Read the result

The child's last message is its report. Tell the child in its task or agent definition what that message must contain. The parent gets it with the run time and the session file:

```text
Sub-agent "retry-scout" completed (1m 12s).

The delay is set in src/webhook.ts:48.

Session: /home/you/.pi/agent/sessions/.../child.jsonl
Resume: subagent_resume with this sessionFile

Sub-agent context: 48K/200K tokens (24%) used at finish.
```

The first line tells how the run ended:

| First line says | Meaning |
| --- | --- |
| `completed` | The child finished. |
| `failed` or `was cancelled` | An error or a stop ended the child. Its last output can be incomplete. |
| `needs help` or `requested help` | The child ended with an open question, which [messaging](messaging.md#when-no-answer-comes) calls "needs input". Resume it with the answer. |

A report that reached the model's output limit ends with a warning that it may be incomplete. For long results, let the child write a file and name the path in its last message.

### See what children cost

With Pi 1.8.0 or later, the parent's footer and `/session` include the cost of its children and of their children. A child's cost is added when its result arrives.

The totals leave out agents that use [LLM-as-a-verifier](llm-as-a-verifier.md). They also leave out what a child does after its parent closed.

During a long wait, the parent's prompt cache can expire, and its next turn then costs more. To refresh the cache while children or background jobs run, set `"cacheWarming": "streaming"` in `settings.json` in the [agent dir](reference/settings.md#agent-dir). Each refresh is a paid model request, and the refreshes of one wait stop after an hour at most. This setting replaces Pi's default `"idle"`, so Pi no longer refreshes the cache between your prompts when no child or job runs.

## Resume a child

Resume a child to give it follow-up work with its earlier context. Ask the parent, or open `/subagents`, select the child on the Completed tab, and press `m`.

The parent model calls `subagent_resume` with the session file from the result:

```json
{
	"sessionFile": "/home/you/.pi/agent/sessions/.../child.jsonl",
	"task": "Also check whether the delay has an upper bound."
}
```

The child keeps the settings of its first launch, such as its mode, model, tools, extensions, and working directory. Later edits to those fields in the agent definition do not reach it. Launch a new child to use them.

You can pass `model` or `thinking` to change the model. The change also stays for later resumes.

Set `auto-exit: false` in an interactive agent whose resumed children must stay open. Without the field, a resumed interactive child closes after its answer.

To reach a child that still runs, send it a [message](messaging.md). You cannot resume it until it ends.

Launch a new child instead of resuming in these cases:

- The child ran with `no-session: true`.
- The child stopped because its context window was nearly full, or its agent definition blocks a resume after a timeout. See [limits](limits.md).
- The session is an attempt of an [LLM-as-a-verifier](llm-as-a-verifier.md) run.

Do not resume one session from two Pi processes at the same time. pi-subagents detects a running child only in the Pi process that launched it.

A child with its own worktree resumes in that worktree. See [worktrees](worktrees.md).

## Decide what happens when the parent closes

By default, children stop when the parent session closes. The parent session closes when you quit Pi, and also when you switch sessions with `/new`, `/resume`, or `/fork`. A `/reload` does not stop children, and their results still arrive.

To let a child finish on its own, set:

```yaml
parent-close-policy: continue
```

If the parent closes first, no session receives the child's result. Tell the child to write its result to a file. Do not combine `continue` with `no-session: true`, because the report is then lost.

## Launch children through a wrapper command

Children start with the same Pi as the parent. If you start Pi through a wrapper that sets up its environment, give children the same command:

```bash
PI_SUBAGENT_PI_COMMAND="my-wrapper pi" my-wrapper pi
```

pi-subagents adds Pi's arguments to the end of the command, so the wrapper must pass them on. The command applies to new and resumed children.

Put quotes around a path with spaces:

```bash
PI_SUBAGENT_PI_COMMAND="'/path with spaces/my-wrapper' pi" pi
```

No shell reads the value, so `~` and `$HOME` stay as they are. Write the full path.
