# Limit a child's time and context

Set a time limit for a child that might get stuck, and leave it enough time and room to write a report. A child has no time limit until you set one.

Set the limits in the agent definition, as [`worker`](examples/agents/worker.md) does. A prompt cannot change them.

```yaml
timeout: 1800
idle-timeout: 600
timeout-warn-threshold: 80%
context-warn-threshold: 60%
```

This child gets 30 minutes in total, and 10 minutes without a finished step. At 80% of either limit, it is interrupted to write its report. When its context window, the text that its model can read at once, is 60% full, it is told to finish. [Agent definition fields](reference/frontmatter.md) lists the accepted values.

## Choose a time limit

`timeout` limits the whole run, waits included.

`idle-timeout` catches a child that hangs. Its clock restarts each time the child finishes a message or an action, such as a command. Output from a command that still runs does not count, so set this limit well above your slowest command. In the example, even a busy build is cut off after 8 minutes, which is 80% of the limit.

Give only a `timeout` to a child that waits for you, for its own children, or for background jobs.

## Get a report before the time runs out

`timeout-warn-threshold` needs one of these time limits. Without this field, a time limit stops the child in the middle of its work. With `80%`, the child is interrupted earlier, even during a command, and uses the remaining time to write its report, without tools.

The result then says `completed its time-limit wrap-up`. The report can be partial, so check what is left.

## Continue after a stop

The child's file changes stay, so check them before you continue. If the result says that the stop could not be confirmed, the child may still be working. Close its terminal, or ask the parent to find and stop what still runs, before you launch another child.

A child that is stopped without an early report returns at most its last text. If there is none, `/subagents` shows the path of the file that holds the child's whole conversation.

Repeating a task can also repeat what it did outside your files, such as a payment. For an agent with such tasks, set `on-timeout: block-resume` before you launch it. The parent then cannot resume a child that a time limit stopped. It can still resume a child that reported in time.

Ask for a new child with a smaller task:

```text
Launch a new worker to write the parser tests for empty input. The last one ran out of time.
```

You can also ask the parent to resume the old child. Its clock starts again, with the limits from its launch.

## Get a report before the context window fills up

When a child's context window is nearly full, Pi summarizes the older messages, which can lose details. `context-warn-threshold` tells the child to finish before that. Choose a lower value for an agent that reads large files, because a warning arrives only after the running command ends and does not stop the child.

The child gets up to three warnings, in the example at 60%, 65%, and 70%. The third tells it to report at once. The parent cannot resume a child that finishes after the third warning, so launch a new one for the rest.

Before you resume a child, check in its result how full the window was, for example `124K/200K tokens (62%) used at finish`.
