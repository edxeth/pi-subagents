# Talk to a running child

You can redirect a child while it works, without starting it again. A child can also ask its parent a question instead of guessing.

## Redirect a child

Tell the parent what the child should do now:

```text
Tell auth-scout to skip src/legacy and report only on src/api.
```

A busy child reads the message after its running commands finish. A child that has ended takes no messages. Resume it instead ([Launch and resume children](launching.md)).

You can also type to an interactive child in its own terminal. If you stop the child there with **Escape**, messages do not wake it until you type to it again.

A message does not count as your approval, for example for a deployment. Give the approval yourself, in an interactive child's terminal.

## Interrupt a child

If a child is stuck in a command, ask the parent to interrupt it. If the child is itself waiting for one of its own children, that one can stop too.

```text
Interrupt api-worker. It should run only test/api.test.ts.
```

The command stops, and the child continues with your message. If the command does not stop, tell the parent to stop the child and resume it with your message.

## Let a child ask its parent

Every child is told whom it can ask. A background child asks its parent, because you cannot answer it there. An interactive child can ask you in its terminal, and it can ask its parent too. If `message-to` or `deny-tools` keeps a child from messaging its parent, a background child puts its open questions in its report, and an interactive child asks only you.

Do not set `async: false` for an agent that asks questions. The parent then waits for the child's result and cannot answer.

Say in the agent's body when it should ask:

```markdown
Before you change an exported function, ask your parent with subagent_message (to "parent", kind "question").
Then call subagent_wait_answer.
```

The parent answers, and the child goes on with the same work.

Leave out the second line in an interactive agent. Its terminal stays open, and the answer starts it again.

A background child waits 10 minutes for the answer. Set `reply-deadline` to change that time, in seconds. When the time is up, the child ends and the parent gets the question as the result. You can still answer:

```text
Resume parser-worker. Tell it to rename the function and update its callers.
```

## Let two agents message each other

By default, a child can message only its parent and its own children. Before you connect two agents, set a `timeout` on both ([Limit a child's time and context](limits.md)). Otherwise they can message each other without end.

Children of the same parent are `siblings`, one of the values in [Agent definition fields](reference/frontmatter.md). In this example, `api-worker` may tell its sibling `ui-worker` about a changed interface. In `api-worker.md`, set:

```yaml
message-to: parent, children, siblings:ui-worker
```

In `ui-worker.md`, set:

```yaml
message-from: parent, children, siblings:api-worker
```

Each list replaces the default. Keep `parent` in both, or the child cannot ask its parent and get an answer.

These fields only allow messages, so say in the body of `api-worker` when to send one, such as "Tell ui-worker when you change an interface". Launch `ui-worker` first, because `api-worker` is told at its own launch which agents it can message. The message is information for `ui-worker` and cannot change its task.
