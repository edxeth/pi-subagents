# Issue 17 re-check: findings to validate (written 2026-11-04 by the root session)

Environment: pi-subagents live checkout ~/.pi/agent/extensions/pi-subagents at d71e28fd9 (unmodified; the only
untracked file is the ticket .scratch/subagent-comms/issues/17-report-lost-at-turn-end.md), Pi 1.4.0 at
~/.bun/install/global/node_modules/@earendil-works/pi-coding-agent (agent loop in ../pi-agent-core/dist/agent-loop.js).
The user's ~/.zshrc line 162 exports PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN=1; every probe below inherited it unless
a run says otherwise.

## Claims
See claim.md. C1 = the symptom. C2 = the ticket's cause (child-side auto-exit agent_end handler + ctx.hasPendingMessages()
not counting custom steers -> endRun -> shutdown). H2 = competing cause found here (caller-side terminal-summary reaper).

## Experiments (all on the unmodified live checkout)
Probe = ticket's "lightmax" probe: root `pi -p` (Haiku 5.5, thinking low) launches probe-parent (background, auto-exit,
Haiku 5.5 thinking max), which launches probe-kid (sleep 2; echo KID-DONE), then must stream a 60-line list with no tool
call, then answer "GOT RESULT: <report>". Harness: run.sh (copy of /tmp/verify-this/lost-report/lr-run.sh plus an
observer extension, observer/obs.js, loaded by the root via -e and by probe-parent via its extensions: list).
The observer only logs Pi events, signals, child exits, and every process.kill / ChildProcess.kill with a stack.
With ISSUE17_SUPPRESS_REAPER=1 the root's observer drops exactly the SIGTERM whose stack goes through pollOnce and not
through beginKill/onAbort/enforceTimeout (that is, the terminal-summary reaper); everything else is unchanged.
Correct success criterion: the ROOT session's subagent_result for probe-parent contains "GOT RESULT: KID-DONE"
(the handoff's "root output ends with GOT RESULT" criterion is wrong: the root is told to print the last 2 lines of the
result, which are the Resume/context footer lines).

| Run | Variant | Report answered by probe-parent | Root got the answer | report -> parent exit |
|---|---|---|---|---|
| /tmp/verify-this/lost-report/run41 | original probe, no observer | no | no (got the 60-line list) | 2.50 s (completion entry) |
| runs/base-1 | observer, no suppression | no | no | SIGTERM at +2.66 s, exit 143 |
| runs/base-2 | observer, no suppression | no | no | SIGTERM at +1.22 s, exit 143 |
| runs/base-3 | observer, no suppression | yes, but not a race: the list turn ended in a provider error; Pi's retry run drained the queued report BEFORE the model wrote the list, so list + GOT RESULT came in one message | yes | exit 0 |
| runs/treat-1 | reaper SIGTERM suppressed | yes ("GOT RESULT: KID-DONE" at +2.84 s) | yes | exit 0 |
| runs/treat-2 | reaper SIGTERM suppressed | yes (+3.39 s; 2 reaper SIGTERMs dropped) | yes | exit 0 |
| runs/treat-3 | reaper SIGTERM suppressed | yes (+3.36 s; 3 reaper SIGTERMs dropped) | yes | exit 0 |

Run analysis: `python3 analyze.py <run>` (in this directory). Raw: runs/<run>/obs.jsonl, sessions under
~/.pi/agent/sessions/--tmp-verify-this-issue17-recheck-runs-<run>-sandbox--/.
Older artifacts agree: in every earlier lost run (lost-report run11-13, run21-22; validator-ab haiku-max/run3,
haiku-high/run3) the parent's pi-subagent-completion entry is 1.7-2.65 s after the report entry with no assistant message
in between; in every answered run (run1-3, run31-32, all thinking low) the answer came 0.9-1.7 s after the report.

## Observed sequence in a lost run (runs/base-1/obs.jsonl, probe-parent and root)
1. probe-kid exits 37 s before the list ends (child_exit 18:06:20.384); the report is routed then, while probe-parent
   streams the list, so Pi queues it with agent.steer() (agent-session.js sendCustomMessage ~1857).
2. 18:06:57.692 list message_end (stop) -> turn_end -> turn_start (turnIndex 2) -> custom subagent_result message_start/end
   at 18:06:57.695. NO agent_end, NO agent_before_settle anywhere between the list and the exit.
3. 18:06:58.896 turn-3 assistant message_start (model thinking).
4. 18:07:00.353 root: process.kill(-<probe-parent pgid>, SIGTERM) with stack
   terminateBackgroundChildProcess (src/runtime/shutdown.ts:107) <- background-watch.ts:124 (reaper kill)
   <- pollOnce (background-watch.ts:406). Same ms: probe-parent receives SIGTERM, session_shutdown (reason quit),
   exit code 143. The root's watcher then reports probe-parent "completed" with the list as summary (exitCode 0,
   because the SIGTERM handler's session_shutdown wrote a "done" sidecar).

## Source chain (H2)
- pi-agent-core agent-loop.js runLoop (~L181-195): after turn_end the loop drains the steering queue; if it holds a
  message the inner loop continues with another turn. agent_end is emitted only when no steer/follow-up is left
  (or on error/abort, which returns early without draining).
- src/runtime/background-watch.ts createTerminalSummaryReaper (L83-128), poll every 1000 ms (L409), grace 1000 ms (L224):
  reaps any autoExit child (titles.ts shouldReapStableTerminalSummary) whose getTerminalAssistantSummary is unchanged
  across the grace, unless <session>.durable-wait exists (L96).
- src/agents/titles.ts getTerminalAssistantSummary (L145-162): walks back over entries, SKIPS every entry whose type is
  not "message" (L149) - so a custom_message (subagent_result) after the last assistant message is ignored - and returns
  the last assistant text when its stopReason is not toolUse.
- src/runtime/durable-turn.ts L187-206: the .durable-wait marker is written only when the run reaches
  agent_before_settle while reporting work is outstanding. A report that arrives while the parent streams is drained
  inside the loop, so the run never reaches that boundary before the continuation, and no marker protects it.

## Why C2 (the ticket's cause) does not explain these losses
- No agent_end fires between the interim turn and the kill (observer logs above), so the agent_end handler at
  src/tools/subagent-done.ts:525 never runs in the lost runs.
- ctx.shutdown() is a no-op in print mode: modes/print-mode.js calls session.bindExtensions() with no shutdownHandler,
  agent-session.js L2673 keeps _extensionShutdownHandler undefined, and the context action is
  `shutdown: () => { this._extensionShutdownHandler?.(); }` (L2827). So endRun()/requestShutdown cannot end a pi -p child;
  a pi -p child ends when its run settles (print mode returns) or on SIGTERM/SIGHUP.
- endRun writes pi-subagent-completion synchronously (exit-signal.ts appendCompletionEntry). In every lost run that entry
  is 1.2-2.7 s after the report, matching the reaper's 1 s poll + 1 s grace, not a turn end.
- Thinking-level correlation: the continuation must write its first assistant message within roughly 1-3 s to beat the
  reaper. Thinking low does (0.9-1.7 s); thinking max/high does not.

## Parts of C2 that are still true (secondary)
- pendingMessageCount counts only _steeringMessages/_followUpMessages (agent-session.js L1954); custom steers go to
  agent.steer() only (L1857), so ctx.hasPendingMessages() is false while a pi-subagents report is queued.
- agent_end CAN fire with a queued, uncounted custom steer: (a) a turn ending in error/abort returns from runLoop
  without draining (seen in runs/base-3: agent_end hasPending=false after an error turn while the report was queued; the
  auto-exit handler took the error branch, and Pi's retry run drained the report); (b) a report routed after the
  post-turn_end drain but before the auto-exit handler runs (narrow; not observed).
- If endRun runs in that window it writes the "done" sidecar early. Unverified consequence for INTERACTIVE (mux pane)
  auto-exit children: the parent's pollForExit (src/mux/poll.ts L202-226) returns as soon as it consumes the exit sidecar,
  so the caller may finalize with the interim text while the child's TUI continues (TUI shutdown is deferred to
  agent_settled, interactive-mode.js checkShutdownRequested).

## Reachability notes
- The user's PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN=1 makes the parent keep streaming after every async launch, so a
  report often arrives mid-stream. With the default, a launch-only batch ends the turn and the durable hold writes the
  marker, which then protects the rest of the run (marker cleared only at agent_settled). A batch with a non-launch
  sibling (batch-classifier.ts L78) keeps running with the default too, so the race is reachable without the opt-out.
  RESULTS (opt-out unset, same probe otherwise):
  - runs/default-1, default-2 (launch-only batch): coordinator-only stop -> agent_end -> agent_before_settle hold ->
    report drained at the start of the continued run -> list + GOT RESULT in one message; no reaper kill; root got the
    answer (2/2). No race window: the report was in context before the answer.
  - runs/sibling-1, -2, -3 (subagent + bash in one batch): no stop, parent streams the list, report drained into a
    continuation turn, root reaper SIGTERM (stack via pollOnce, background-watch.ts:124) 2.0-2.4 s after the report,
    exit 143, root got the list (3/3 lost).
- Not specific to child reports: any steer drained into a continuation of an auto-exit background child (subagent
  messages/letters, background job exit reports, pings, answers) after an assistant stop message is exposed the same way.

## Candidate permanent fixes (to be challenged)
F1a  Reaper: treat any LLM-context entry after the last assistant message (custom_message, like a user message) as
     "not terminal". Mirrors Pi's own rule (agent-session.js _buildBoundaryContext: canContinue when the final role is not
     assistant). Risk: a display-only custom message (triggerTurn false) after a final answer would block reaping of a
     child that then hangs at exit.
F1b  Reaper: require the child's own completion verdict (exit sidecar present: endRun / subagent_done / error) plus the
     stable summary before SIGTERM. Matches the reaper's stated purpose ("finished its answer but never exited"). Needs
     F2 so an early sidecar cannot be written while a report waits.
F1c  Reaper: consult <session>.state (child-state-recorder) and reap only when the run is not active (idle/exited).
     Depends on observation not being disabled (PI_SUBAGENT_DISABLE_OBSERVATION) and on 500 ms throttled writes.
F1d  Child: keep the .durable-wait marker (renamed or documented as "run open") from agent_start to agent_settled for a
     watched pi -p/json child, so the reaper only reaps a settled run whose process did not exit. Covers every
     continuation kind; loses the reaper's shortcut for post-answer work (for example auto-compaction after the answer).
F2   Child auto-exit (subagent-done.ts:525): count steers pi-subagents queued and Pi has not yet taken into the
     transcript (message_start of that custom message) as pending, as the ticket proposes. Secondary: needed for the
     interactive sidecar path and for F1b, not sufficient for the observed print-mode loss.
F3   Upstream Pi: make ctx.hasPendingMessages() include agent.hasQueuedMessages() (custom steers). Out of this repo.
