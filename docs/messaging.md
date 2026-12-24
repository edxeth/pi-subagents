# Message a running child

The `subagent_message` tool carries short plain text between the running sessions of one subagent tree.

The model calls the tool. To make it happen, tell your session what you want, such as "tell scout to skip the tests", or write it into an agent definition.

## Send a message to a child

The parent addresses a running child by its name or its id:

```json
{
	"to": "auth-scout",
	"message": "Skip src/legacy. Report only on src/api.",
	"kind": "request"
}
```

The `kind` says what the receiver must do. Use `note`, the default, for information and `request` when the receiver must act. The sections below cover `question` and `interrupt`, and [Background jobs](background-jobs.md#move-a-running-bash-call-to-the-background) covers `background`. See the [tools reference](reference/tools.md#subagent_message) for who may send each kind and for the forms of `to`.

A working child reads a `note` or a `request` after its current tool calls finish. An idle interactive child starts a turn for a `request`, but not for a `note`.

Put long content in a file and send its path. Slash commands in a message stay plain text. A message never carries your authority: the receiver is told that it is not from the user and cannot grant permissions.

A child that has ended takes no messages. Resume it with `subagent_resume` and put the message in its task, as [Launching](launching.md) describes.

## Read the receipt

The sender gets a receipt within about two seconds. `Accepted` means that the child's session took the message, not that the model has read it. `Queued` means that the message waits for the child. Do not send it again.

After four unread messages from one sender to one receiver, the next `note` or `request` is refused until the receiver takes its next turn.

If you pressed Escape in a child's pane, messages no longer start a turn there. Type in that pane to let the child continue.

## Interrupt a running call

Use `interrupt` when a child is stuck in a command or does the wrong thing:

```json
{
	"to": "auth-scout",
	"message": "Stop the full test run. Run only test/api.test.ts.",
	"kind": "interrupt"
}
```

The running call stops, and the child continues in the same session with your message. An idle child, or one that waits for an answer, gets the message without a stop.

The tool waits up to 10 seconds for the child to confirm. A result that says `not stopped yet` means that the call ignores the stop. The child then reads the message when the call ends. To end the child instead, use `subagent_kill`, then `subagent_resume` with the message as the task.

An interrupt also stops a grandchild if the child is waiting for that grandchild's result in a `subagent` call.

## Let a child ask its parent

A child asks with the kind `question`. Tell it when to ask in the body of its agent definition:

```markdown
Before you change an exported function, ask your parent with subagent_message (to "parent", kind "question").
Then call subagent_wait_answer.
```

[`worker`](examples/agents/worker.md) is a whole definition with such a rule.

The child asks, and can work on other things until it needs the answer:

```json
{
	"to": "parent",
	"message": "May I rename parseUser to readUser?",
	"kind": "question"
}
```

The parent answers with the id of the question, which its copy of the message shows:

```json
{
	"to": "parser-worker",
	"message": "Yes. Update the callers too.",
	"reply_to": "m-1a2b3c4d"
}
```

Always set `reply_to`. A message without it does not answer the question.

How the child waits depends on its mode:

- A background child calls `subagent_wait_answer`, which has no parameters. It returns when the answer arrives. It also returns early for a `request`, and the child then calls it again.
- An interactive child ends its turn. Its pane stays open, and the answer starts its next turn.

A child can have one open question at a time.

### When no answer comes

The child waits until its reply deadline, which is 600 seconds after it asked. Change it with `reply-deadline` in the [agent definition](reference/frontmatter.md). At the deadline the run ends as "needs input", and the parent gets the question as the child's result. The first line of that result says `needs help` or `requested help`. An interactive child without `auto-exit` stops waiting but keeps its pane open.

To answer after the run has ended, resume the child and put the answer in the task. A `no-session` child cannot be resumed, so launch a new one.

The wait does not use up `idle-timeout`, but it does count toward `timeout`. [Limits](limits.md) covers both.

### When the parent cannot answer

Some parents cannot reply while the child runs. The question then ends the child's run at once as "needs input". This happens in these cases:

- The parent waits for the child's result, for example because the agent definition sets `async: false`.
- The parent's process has ended.
- The parent runs with `pi -p`, and `PI_SUBAGENT_DISABLE_DURABLE_TURN=1` is set.

For a back-and-forth, leave `async` at its default. A parent also reads nothing while its own tool call runs, so start long commands as [background jobs](background-jobs.md) while a child may ask.

## Send a message to the parent

A child's final report reaches its parent in full, so results belong there. A message is for something the parent must act on before the child finishes:

```json
{
	"to": "parent",
	"message": "Stop editing src/api/user.ts. I am rewriting it.",
	"kind": "request"
}
```

A child's `note` or `request` starts a turn in an idle interactive parent.

## Choose who may message whom

By default, an agent exchanges messages only with its parent and its own children. Two frontmatter fields change that:

- `message-to` lists whom the agent may send to.
- `message-from` lists who may send to the agent.

A message passes only when the sender's `message-to` and the receiver's `message-from` both allow it. Your top-level session has no restriction of its own, but a child's `message-from` still applies to it.

For example, let a worker message a reviewer that the same parent launched. In `worker.md`, set:

```yaml
message-to: parent, children, siblings:reviewer
```

In `reviewer.md`, set:

```yaml
message-from: parent, children, siblings:worker
```

A field replaces the default, so keep `parent` in both lists. Without it in `message-to`, the child cannot ask questions. Without it in `message-from`, the parent cannot answer them.

Each field takes a list of [selectors](reference/frontmatter.md#message-selectors). One invalid rule stops every agent from loading. See [Bad values](reference/frontmatter.md#bad-values).

A child keeps the rules from its first launch, also after a resume.

Only a message from its parent can change a child's task. The receiver is told to treat a message from a sibling as information.

## Message a group

To reach several running members in one call, address a group:

```json
{
	"to": "children",
	"message": "The API is frozen. Do not change src/api.",
	"kind": "note"
}
```

## Stop an endless exchange

Nothing limits how long two members keep messaging each other. Set `timeout` on agents that run without supervision, as [Limits](limits.md) describes.

## Turn messaging off

To turn it off everywhere, set this [environment variable](reference/environment-variables.md) before you start Pi:

```bash
PI_SUBAGENT_DISABLE_MESSAGING=1 pi
```

To isolate one agent, set both fields in its definition:

```yaml
message-to: none
message-from: none
```

`message-to: none` or `deny-tools: subagent_message` alone stops only sending. The agent still receives messages.

A child that cannot send cannot ask questions. Tell it to put open points in its final report.

## Move from `caller_ping`

Version 3.0.0 removed the `caller_ping` tool. In agent definitions and prompts, replace it with a `subagent_message` call:

```json
{
	"to": "parent",
	"message": "Which database should I use?",
	"kind": "question"
}
```

Two things change for you:

- The run does not always end. When the parent can answer, the child continues, so tell a background child to call `subagent_wait_answer`.
- `deny-tools: caller_ping` no longer stops a child from asking. Use `message-to: none`, which also stops its notes and requests.
