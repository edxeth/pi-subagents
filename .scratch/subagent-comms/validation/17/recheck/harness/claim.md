# Claims under test (issue 17, pi-subagents d71e28fd9, Pi 1.4.0)

## C1 (symptom, from the handoff/ticket)
A background (pi -p, auto-exit) parent that ends a turn with no tool call while its last child finishes
loses the child's report: its caller receives the turn's interim text, and the report stays unanswered.
Falsifiable: the lightmax probe (probe-parent at thinking max) ends with the root NOT printing
"GOT RESULT: KID-DONE" and the parent's session holding subagent_result with no assistant message after it.

## C2 (cause, from the handoff/ticket)
The child-side auto-exit agent_end handler (src/tools/subagent-done.ts:525) sees ctx.hasPendingMessages()
false because Pi counts only queued user text, so endRun() writes the done sidecar and requests shutdown,
and that shutdown ends the process before the continuation answers.
Falsifiable predictions: in a lost run the parent emits agent_end after the interim turn and before the
continuation; endRun appends pi-subagent-completion right then (ms after the report entry); the process
ends because of ctx.shutdown().

## H2 (competing cause, from source reading in this session)
The report is queued with agent.steer() while the parent streams; Pi's loop drains it after turn_end and
starts the continuation without agent_end. The CALLER's background watcher (terminal-summary reaper,
src/runtime/background-watch.ts createTerminalSummaryReaper, 1 s poll, 1 s grace, autoExit children only)
reads the parent's session, skips the custom_message entry, sees the interim assistant "stop" text as a
stable final summary, and SIGTERMs the parent during the continuation.
Falsifiable predictions: no agent_end between the interim turn and the exit; the parent receives SIGTERM
(exit code 143) 1-3 s after the report entry; the root's process.kill(SIGTERM) stack goes through pollOnce;
suppressing only that SIGTERM makes the same probe answer "GOT RESULT: KID-DONE".
