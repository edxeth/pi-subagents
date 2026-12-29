# Agents wake up at their limits instead of being killed

Status: accepted (2026-12-29)

A time limit used to stop the subagent's process. In the week of 22 to 29 December 2026, `idle-timeout` stopped 13 of 674 `worker` sessions, every one inside a `bash` call nested in a codemode script. About six of those commands were slow but working, three were stuck or pointless, four were unclear. `timeout` stopped none of 129 `ui-implementer` sessions, but its early wrap-up took the tools away at 80%, and some agents cut checks to beat it. Parents interrupted 45 subagents in the same week: all 45 went on within 33 s.

Decision: a subagent acts on its own limits inside its own process. The runtime moves or cancels what hangs and wakes the agent, which draws its own conclusions. The parent stops the process only when the subagent gives no sign of life, or when `timeout` is reached.

## The idle limit, in the subagent

The clock restarts at a finished assistant message, a model stream update, a tool call's start or end, and output of a running foreground call. It also restarts at the start of a run or a model request, the end of a compaction and a closed dialog, so that a request after a long wait gets its full limit. Output alone counts for at most three limits per call, so an endless printer is not active for ever. Output of a background job never restarts it.

When the limit passes, the runtime does the first of these that applies, and sends the agent a message, drawn as a card, that names what was silent, for how long, and what the runtime did:

1. The subagent waits for a person (an idle pane, also one that the operator took over before a `/reload`, or an open form), for its parent's answer up to the reply deadline, or for its own running subagents: nothing is done and no message is sent.
2. A foreground `bash` call runs: it moves to a background job (ADR 0011), addressed by its invocation. The rest of a codemode script does not run, and the message says so.
3. Another tool call runs, or a `bash` call that cannot be moved: the run is aborted and goes on with the message. Sibling calls end with it.
4. The model request is silent (state `waiting-model` or `streaming`): it is aborted and the run goes on with the message.
5. Only background jobs are left: the agent is woken.
6. The session stands still without any of these: Pi compacts, Pi pauses before it repeats a failed request, or a handler of another extension is slow. This can be Pi at work, so nothing is done until it has lasted three limits and at least 15 minutes. Then the runtime aborts, and the agent goes on with the message. An abort ends a compaction and a pause, but no handler that ignores it. A compaction outside a run, such as `/compact`, is aborted too; a pane that waits for a person then gets the message without a turn.

Wake-ups are counted per subject: the call, the job or the model request. Assistant text and job status polls never reset the count; only the end of the subject does. At the third wake-up about a silent job without a time limit of its own, the runtime stops that job. A job is silent when it printed nothing since the wake-up before. A job that keeps printing does not count when the agent has `exec_command`: it is woken at each limit and decides. Without that tool it cannot end the job, which would hold its run for ever, so a printing job counts like a silent one. A job with its own time limit is left to it. The messages name the rule that applies; a pane that stays open for a person is not woken about a job, and its message says so.

## Signs of life

Whatever restarts the clock also writes a progress stamp, at most one per second. Without that, a model that streams for longer than the limit would look frozen. Each time the idle limit passes and the subagent has acted, or has found that it waits for something legitimate, it writes a new progress stamp. It also writes one at each limit of a standstill before its abort (6). It writes none when an abort ended nothing, after three aborted model requests in a row, or when a standstill comes back after its abort before a model request completed.

The parent's idle clock is only a watchdog on that stamp. `src/launch-contract/limit-instants.ts` holds every instant that both processes use. At the limit plus a margin (the smaller of 60 s and 20% of the limit) without a new stamp, it alerts the parent agent. The alert does not draw on the idle alert allowance and does not depend on `idle-alert`. When a second full limit passes without a stamp, it stops the process as an idle-timeout. That limit counts only time in which the parent itself ran, so a computer that slept does not end healthy subagents. That stop does not depend on the alert reaching anyone: a parent in a sync wait, one without alerts, and one the operator stopped with Escape all get the result.

A frozen process handles no hangup, so closing its pane does not end it. The pane's launcher (`src/launch/process/run-child.mjs`) passes SIGHUP or SIGTERM on and sends SIGKILL when the subagent has not exited 12 s later. A healthy one can need 10 s to end its own subagents and capture their worktrees. This holds however the pane was closed, also when the parent is gone. When the launcher reports no end within that time plus 3 s after a close at a limit, the parent reports a stop that it could not confirm.

Limits are times of day, and Node's timers stand still while a Linux computer sleeps. Both processes therefore look at the clock in steps of at most 15 s, or half of a shorter `idle-timeout`. After a sleep, the parent waits for one and a half steps before it marks a sign as missing.

## The whole-run limit

- At `timeout-warn-threshold`, now 80% by default whenever `timeout` is set, the agent gets a message. Nothing is cancelled and no tool is taken away. In a pane that waits for a person, the message starts no turn, also while a job or a subagent runs. The field no longer applies to `idle-timeout`; `false` turns the message off.
- The report phase starts at `timeout` minus the smaller of 120 s and 20% of `timeout`. The subagent cancels its running calls, stops its jobs and its own subagents, refuses further tool calls, asks for the final report, and exits after it. The process is the same one; nothing restarts. A question to the parent that is still open can get no answer any more: the request names it, and the parent adds it to the result when the report leaves it out.
- At `timeout` the parent stops the process if it still runs. No output extends this instant.
- A run that ends in its report phase is completed, with a note that its time limit ended it. `on-timeout: block-resume` applies to it as to a stopped run.
- The subagent records that verdict itself when its report phase starts, because a `parent-close-policy: continue` subagent can outlive its parent. It gets the policy from its launch environment: a `standalone` session holds no launch metadata. A run that ended before the phase has no verdict.
- The parent judges the end by the subagent's own evidence, the time in the exit record or that verdict, and not by when it looked: a busy parent or a computer that slept looks late. Without evidence, a first look more than 4 s after the start of the phase waits one second, so that the end of a run that crashed earlier arrives first.

By the time the parent stops a process, the subagent has already tried to cancel its running calls, so its worktree can usually be captured. A stop that cannot be confirmed still says so.

## Considered

- Cancelling the silent command. Simpler, but it loses the slow commands that work, which were the most frequent case.
- Waking the subagent with a letter from its parent. A frozen subagent reads no letter, and letters inherit the limit of unread messages, the sender's name and the switch that turns messaging off.
- Never stopping an idle subagent. A frozen process would keep a waiting parent waiting for ever, and so would a subagent whose model gives no answer: waking it does nothing. The user approved the stop for both, each after an alert.
- Keeping the report-only restart. It needs proof that the old process stopped, which failed in 3 of 15 cases.

## What this changes

- ADR 0011: a call also moves at the idle limit, not only on request. Its other rules hold.
- ADR 0006: the timeout wrap-up run no longer exists. The outcome rows for it describe the report phase.
- A subagent without a limit is unchanged. Attempts of the verifier keep ignoring limits.
