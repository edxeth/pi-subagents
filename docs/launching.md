# Launch and resume children

Ask an agent to do part of your work and report back, while your own conversation stays short. Launch several children together when their tasks do not depend on each other.

## Launch a child

Name the agent and say what the report must contain. This prompt uses `scout` from the [pi-subagents](../README.md) quick start:

```text
Use scout to find where the retry delay is set. Report the file and line.
```

The parent writes the task and starts the child. You can keep typing. When the child finishes, its report appears in your conversation, and the parent answers you.

## Launch several children

Ask for all of them in one prompt:

```text
Have one scout find where the retry delay is set and another find what writes the audit log.
```

They run at the same time, within the limit in [Limit how many children run at once](child-capabilities.md#limit-how-many-children-run-at-once).

By default, children work on your files and can overwrite each other's edits. Before you let several of them edit code, follow [Give a child its own copy of the code](worktrees.md).

## Read the report

The report is the child's last message. The line above it names the child and says how it ended. In `retry-scout (scout)`, `scout` is the agent and `retry-scout` is the name that the parent chose. Use that name in later prompts.

If that line says `failed` or `cancelled`, the report can be incomplete. If you see `needs help` or `requested help`, the child stopped with a question. Give the parent the answer and ask it to resume the child.

To keep a long result out of your conversation, use an agent that can write files. Ask it to save the result and report only the file's path.

## Resume a child

For a child that still runs, use [Talk to a running child](messaging.md). Resume a finished child from one Pi window only, because two windows would write to the same session.

A resumed child still knows its earlier work:

```text
Resume retry-scout and ask it whether the delay has an upper limit.
```

You can also open `/subagents`, select the child on the **Completed** tab, press **m**, and enter the new task.

A resumed child keeps the tools and instructions that it started with. Launch a new child after you edit the agent definition, or when the old one has no room left for more work.

## Choose where the child runs

By default, a child is interactive. It opens in its own terminal, where you can read along and type, and needs the setup in [Watch children in the Herdr app](herdr.md). Set `mode: background` for work that needs no person, or when you do not use the app.

An interactive child stays open after its answer. Quit Pi there to send its report to the parent. With `auto-exit: true`, the child closes by itself, unless you type in it or press **Escape**. Run `/auto-exit` there to let it close after its next answer.

## Choose whether the parent waits

By default, you can keep working with the parent while a child runs. Set `async: false` for an agent whose report must come first, such as a reviewer. The parent then waits for every child that it launches together with that agent.

To stop a child, use the **Running** tab of `/subagents`, described in [See what your children are doing](observing.md).

## Choose what the child knows

By default, a child sees the task that the parent writes, but not your conversation. Name the files, decisions, and constraints that matter in your prompt.

If that is too much to repeat, set `session-mode: fork` in the agent definition. The child then starts with a copy of the conversation and has less room for new work.

## Choose the model

A child uses the parent's model unless its definition sets `model`. For one launch, name a model in your prompt:

```text
Use scout on anthropic/claude-haiku-5-5 to find where the retry delay is set.
```

To limit the choice, list the alternatives to the agent's own model:

```yaml
model: anthropic/claude-sonnet-5-6
allowed-models: anthropic/claude-haiku-5-5, anthropic/claude-opus-5-6
```

A launch on any other model fails. To ignore every request for another model, set `allow-model-override: false`.

## See what children cost

With Pi 1.8.0 or later, the cost in the footer and in `/session` includes your children, except for the agents described in [Run several attempts and keep the best one](llm-as-a-verifier.md).

Cache warming works whether you start Pi with Node or Bun. No runtime setting is needed.

After a long wait for a child, the parent's next answer can cost more. With `"cacheWarming": "streaming"` in `~/.pi/agent/settings.json`, Pi sends paid requests while children or background jobs run, for up to an hour, to keep that answer cheaper.

## Use agents in a script

`pi -p` stays open until every child has reported, so one command can delegate and use the result:

```bash
pi -p "Use scout to find where the retry delay is set, then explain the code."
```

Every child of `pi -p` runs in the background, whatever its `mode` says.

## Let a child finish after you close Pi

By default, children stop when you quit Pi or switch sessions with `/new`, `/resume`, or `/fork`. They keep running through `/reload`.

After the parent closes, nobody receives the child's report. To let a child finish, set `parent-close-policy: continue` in its definition before you launch it, and ask for the result in a file.
