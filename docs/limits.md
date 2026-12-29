# Limit a child's time and context

Set a time limit for a child that might run too long or get stuck. A child has no time limit until you set one.

Set the limits in the agent definition. A prompt cannot change them.

```yaml
timeout: 1800
idle-timeout: 600
context-warn-threshold: 60%
```

- `timeout` ends the whole run. This child gets 30 minutes in total, waits included.
- `idle-timeout` wakes a child that is stuck, here after 10 minutes without activity.
- `context-warn-threshold` tells the child to finish when its context window, the text that its model can read at once, is 60% full.

`idle-timeout` alone does not limit how long a busy child works. Only `timeout` does. [Agent definition fields](reference/frontmatter.md) lists the accepted values.

## Wake a stuck child

With `idle-timeout`, a child that hangs gets a message that says what was silent, for how long, and what was done about it. The child then decides how to go on.

| What was silent | What happens to it |
| --- | --- |
| A `bash` command | It moves to the background and keeps running. The child gets its result when it ends. |
| Another action, or a command that cannot move | It is cancelled, together with the actions that run beside it. |
| The model, which sends no answer | The request is cancelled, and the child continues with the message. |
| Pi, while it summarizes the conversation or waits to repeat a failed request, or a slow extension | Nothing until this has lasted three times the limit, and at least 15 minutes. Then it is cancelled, and the child continues with the message. |
| Nothing but background jobs is left | The jobs keep running, and the child is woken. |

If the command was one step of a script that the child runs through the `codemode` tool, the rest of that script does not run. The message says so, and the child has to do the remaining steps itself.

If a background command stays silent, the child can be woken about it again. At the third message about the same command, the command is stopped, unless it has a time limit of its own. A background command that keeps printing is stopped in the same way only if the child has no [`exec_command` tool](background-jobs.md#let-a-child-start-jobs). A child with that tool is woken each time and decides.

A child is not woken while it waits for you, for its own children, or for its parent's answer. The wait for an answer ends at the [reply deadline](messaging.md#let-a-child-ask-its-parent). While an interactive child waits for you, the limit does not stop its background commands.

### Choose the time

The clock restarts when the child writes something, or starts or finishes an action. Output of a running command also restarts it, but for one command only up to three times the limit. Output of a background job does not count.

A command that takes longer than the limit keeps running in the background. If it prints nothing and the child only waits for it, it is stopped after about three times the limit. For a longer silent command, raise `idle-timeout`, or tell the child to give the command a time limit of its own.

A very short limit cuts off scripts, and it cancels requests to a model that is slow to answer. Start with 10 minutes.

### When a child is frozen

A child whose process no longer reacts cannot act on its own limit. Its parent then gets an alert, at most a minute after the limit. If the child shows no sign of life for one more full limit, it is stopped. In the example, the alert comes after 11 minutes and the stop after 21.

The same happens to a child that cannot go on although its process runs: its model gave no answer three times in a row, or something that it runs ignores being cancelled. If the model answers before the stop, the child continues.

Time in which your computer sleeps does not count towards this stop. A child with `parent-close-policy: continue` still acts on its own limits after its parent closes, but then nothing stops it if it freezes.

The alert comes even if you turned off [alerts about silent children](observing.md#get-an-alert-about-a-stuck-child). A parent that waits for the child (`async: false`) gets no alert, but it does get the result after the stop.

## End a run in time

A child with a `timeout` learns about its limit in three steps:

1. At 80% of the time, a message tells it how much time is left. Nothing is stopped. A child inside a long command reads the message only after that command ends, and a child that waits for you reads it with your next message.
2. For the last 2 minutes, it can only write its report. Its running actions are cancelled, its background jobs and its own children are stopped, and it can start nothing new. Children with `parent-close-policy: continue` keep running. A question to its parent that got no answer becomes part of the report.
3. At the limit, it is stopped if it still runs.

With a `timeout` of 10 minutes or less, the time for the report is the last fifth of the limit. It starts at 80%, so the message of step 1 does not come.

To send the message earlier, set `timeout-warn-threshold: 60%`. To turn it off, write `false`. The child still gets the time for its report.

`timeout` also counts the time in which your computer sleeps. If the limit passes during that time, the child is stopped without a report.

## Read the result

| The result says | What happened |
| --- | --- |
| `completed`, `but its time limit ended it` | The child wrote its report in the last minutes. The report can be partial, so check what is left. |
| `ran out of time` | The child was stopped at its `timeout`. |
| `gave no sign of life` | The child was stopped because it was [frozen or could not go on](#when-a-child-is-frozen). |

A child that was stopped returns at most its last text, and the result names what was still running. If there is no text, `/subagents` shows the path of the file that holds the child's whole conversation.

## Continue after a limit

The child's file changes stay, so check them before you continue. If the result says that the stop could not be confirmed, the child may still be running. Ask the parent to find and stop its process before you launch another child.

A child that `gave no sign of life` may not have stopped the commands that it started. Ask the parent to look for them. If the child had its own worktree, what such a command writes there after the stop can be lost.

Ask for a new child with a smaller task:

```text
Launch a new worker to write the parser tests for empty input. The last one ran out of time.
```

You can also ask the parent to resume the old child. Its clock starts again, with the limits from its launch.

Repeating a task can also repeat what it did outside your files, such as a payment. For an agent with such tasks, set `on-timeout: block-resume` before you launch it. The parent then cannot resume a child that a limit stopped, or one that ended in the time for its report. It can still resume a child that finished before that, also one that was woken on the way.

## Get a report before the context window fills up

When a child's context window is nearly full, Pi summarizes the older messages, which can lose details. `context-warn-threshold` tells the child to finish before that. Choose a lower value for an agent that reads large files, because a warning arrives only after the running command ends and does not stop the child.

The child gets up to three warnings, in the example at 60%, 65%, and 70%. The third tells it to report at once. The parent cannot resume a child that finishes after the third warning, so launch a new one for the rest.

Before you resume a child, check in its result how full the window was, for example `124K/200K tokens (62%) used at finish`.
