# Limit a child's time and context

A child runs without a time limit until you set one in its [agent definition](agent-definitions.md).

## Set limits for a typical worker

Start with these fields and adjust the numbers to the work:

```yaml
timeout: 1800
idle-timeout: 600
timeout-warn-threshold: 80%
context-warn-threshold: 60%
```

The [`worker` example](examples/agents/worker.md) is a whole definition with time and context limits.

The fields have the following effects:

| Field | Effect in this example |
| --- | --- |
| `timeout` | The run ends after 30 minutes at the latest. |
| `idle-timeout` | The run ends after 10 minutes without output. |
| `timeout-warn-threshold` | At 80% of either limit, pi-subagents interrupts the child and has it write a final report. |
| `context-warn-threshold` | The child gets warnings to finish at 60%, 65%, and 70% of its context window. |

Each field works without the others, except that `timeout-warn-threshold` needs `timeout` or `idle-timeout`. The limits work for background and interactive children. See the [frontmatter reference](reference/frontmatter.md) for accepted values and defaults.

The parent cannot change these limits in a launch call.

## Choose between timeout and idle-timeout

Use `timeout` for a child that keeps working and never finishes. The clock starts at launch and counts everything, also the time the child waits for an answer.

Use `idle-timeout` for a child that hangs, for example in a command that never returns. The clock starts at launch. It restarts each time the child finishes a message or a tool call.

The following do not count as output:

- a tool call that still runs, however much it prints
- a message that someone sends to the child
- time the child waits for its own children or background jobs
- time an interactive child waits for you to type

Set `idle-timeout` higher than the slowest single tool call you expect. For a child that delegates work or talks with you, use a high value or only `timeout`.

A child that waits for its parent's answer with `subagent_wait_answer` is not idle until its reply deadline. See [Messaging](messaging.md).

When you set both limits, the first one reached stops the child.

## Get a report before the stop

Without `timeout-warn-threshold`, a limit stops the child at once. The parent then gets [the result of a stopped child](#read-the-result-of-a-stopped-child).

With `timeout-warn-threshold: 80%`, the child gets a wrap-up run:

1. At 80% of the limit, pi-subagents stops the child, including a tool call that still runs.
2. It restarts the same session and asks for a final report. Every tool call is blocked.
3. The child reports what it finished and what is left.

The original limit still applies, so the report must fit in the remaining time. In the example above, that is 6 minutes for `timeout` and 2 minutes for `idle-timeout`.

The threshold also shortens the longest possible tool call. With `idle-timeout: 600` and a threshold of 80%, a build that takes over 8 minutes is cancelled. Raise `idle-timeout`, or leave the threshold out when losing the tool call is worse than losing the report.

The parent receives the report as a completed result that says it can be partial:

```text
Sub-agent "parser-worker" completed its time-limit wrap-up (24m 20s). The parent interrupted its active operation at 80% of its whole-run limit so the remaining time was reserved for this report. A short or partial report is expected; check what remains unfinished.

The parser is fixed. The tests for empty input are not written yet.
```

## Read the result of a stopped child

When a child reaches the limit itself, the parent receives the reason and the child's last text. That text can stop in the middle of the work. If a tool call was running at the stop, the result says that the child produced no output, even when it wrote text before the call. That text is in the child's session file, which the result names.

After an idle stop, the first line says that the child stopped producing output.

File changes that the child made before the stop remain. Check them before you continue.

If the result warns that the system could not confirm the stop, look for processes or panes that still run. Stop them before you trust the result or resume the session.

## Continue after a stop

Prefer a new child with a smaller task. A child that used its whole limit once often does so again.

To continue the same session, call `subagent_resume` with the session file from the result. The clock starts again with the limits from the original launch. A later edit to the agent definition does not change them.

Set `on-timeout: block-resume` when a second partial run is unsafe, for example for an agent that writes to an external service:

```yaml
timeout: 900
on-timeout: block-resume
```

After a limit stops this child, `subagent_resume` refuses its session. You can still resume it yourself from [`/subagents`](observing.md). A child that finished its wrap-up report in time was not stopped by the limit, so its session stays resumable.

## End the work before the context window fills up

Set `context-warn-threshold` so that a child reports before compaction can remove details from its context:

```yaml
context-warn-threshold: 60%
context-warn-step: 10%
```

The child receives up to three warnings, here at 60%, 70%, and 80%. The first tells it to avoid new scope, the second to wrap up, and the third to deliver its result now.

The warnings are instructions, not a hard stop. The child sees a warning only after its current tool calls finish, so one very large tool output can still fill the window. Choose a threshold that leaves room for all three warnings before compaction. A `fork` child starts with the parent's conversation in its window, so it has less room for its own work.

When a child finishes after the third warning, its result says that it stopped early as instructed. `subagent_resume` refuses that session because little room is left. Launch a new child for the unfinished work. A child that finishes after the first or second warning stays resumable.

## See how much context a child used

Each result ends with the child's final context use when the numbers are known:

```text
Sub-agent context: 145K/200K tokens (72%) used at finish.
```

Use this line to decide whether a resume has enough room. To remove it from the parent's results, set `report-context-usage: false`. The parent is still told when a child stopped early because of its context warnings.

## Where time limits do not apply

- The attempts of an agent with `llm-as-a-verifier: true` ignore `timeout` and `idle-timeout`. See [LLM-as-a-verifier](llm-as-a-verifier.md).
- A child with `parent-close-policy: continue` has no time limit after its parent exits. See [Launching](launching.md).
