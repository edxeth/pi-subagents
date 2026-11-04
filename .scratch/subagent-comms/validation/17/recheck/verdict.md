# Verdicts (root session, before the adversarial reviews)

VERIFIED (C1 symptom) / NOT VERIFIED (C2 ticket cause) / VERIFIED (H2 caller-side reaper cause)

## C1: a background auto-exit parent loses a child report that arrives while it streams its turn-ending message
Evidence: race-window runs on the unmodified checkout: 6/6 lost (lost-report/run41; runs/base-1, base-2; runs/sibling-1,
-2, -3). In each one, the root received the interim 60-line list as probe-parent's result. probe-parent's session holds
subagent_result with no assistant message after it.

## C2: ticket cause (auto-exit agent_end + ctx.hasPendingMessages() -> endRun -> shutdown kills the continuation)
Predictions vs observations (5 instrumented lost runs: base-1, base-2, sibling-1..3):
- agent_end between the interim turn and the exit: predicted yes, observed 0/5 (turn_end -> turn_start -> report message
  -> continuation; no agent_end, no agent_before_settle).
- completion entry right at a turn end: predicted ~0 ms after the report, observed 1.2-2.7 s after it (all lost runs,
  old and new).
- process ended by ctx.shutdown(): not possible for pi -p (print mode binds no shutdownHandler; ctx.shutdown() is a
  no-op). Observed: SIGTERM received, session_shutdown, exit code 143.

## H2: the caller's terminal-summary reaper SIGTERMs the child during its continuation
- Root process.kill(-pgid, SIGTERM) via pollOnce -> background-watch.ts:124 in 5/5 instrumented lost runs, the same ms
  that probe-parent logs the SIGTERM.
- Counterfactual: dropping only that SIGTERM made 3/3 runs answer "GOT RESULT: KID-DONE", and the root received it
  (runs/treat-1..3). In each treatment run, the dropped reaper SIGTERM(s) came before the answer
  (treat-1 +2.84 s vs answer +2.84 s; treat-2 +2.25/+3.25 s vs +3.39 s; treat-3 +1.23/+2.23/+3.23 s vs +3.36 s).
- Without the race window, nothing is lost (base-3 provider-error retry; default-1/2 durable hold): 3/3 answered.

Confounds and limits: N is small (binary outcome, 3 treatment and 5 instrumented baseline runs). The observer extension
is present in both arms. base-3 is excluded from the baseline because its interim turn errored (no race). The narrow
C2 window (a report routed between the post-turn_end drain and the auto-exit handler) is reachable by reading but was
not observed. Its effect in print mode is limited to an early "done" sidecar. Its effect on interactive mux children
(pollForExit consumes the sidecar) is not verified.

Also wrong in the handoff: re-check step 1 expects the root OUTPUT to end with "GOT RESULT: KID-DONE". The root prints
the last 2 lines of the result (Resume/context footer), so that check fails even on success. Check the root session's
subagent_result content instead (analyze.py: root_received_report_with_GOT_RESULT).

## Adversarial reviews (both read-only, reviewed tree 007d5dbecf64738e4c591f45c7d6bf75f486cde4)
- review-astra.md (openai/gpt-6-astra:xhigh): C1 confirmed, C2 refuted for the recorded losses, H2 confirmed. Recommends F1b plus
  settlement-based success publication plus pending-delivery accounting (medium effort).
- review-fable.md (anthropic/claude-fable-5-1:xhigh): C1 confirmed, C2 refuted, H2 confirmed. Recommends F1d only: a child-owned
  "run open" marker from agent_start to agent_settled/session_shutdown, which the existing reaper check honors (short effort).
- Disagreement: whether an early "done" sidecar is reachable for interactive (mux-pane) children. Root check: prep.ts
  getExtensionLaunchArgs loads the child extension first, so a macrotask-routed report cannot land between Pi's post-turn_end
  drain and the auto-exit handler (Fable). Other continuations after agent_end exist: the print-mode receiver cutoff
  (message-receiver.ts agent_before_settle, continue: true) and attention alerts. In print mode F1d covers them against the reaper, but
  the early "done" sidecar stays (it cannot be superseded, exit-sidecar.ts, and it disables timeout enforcement, background-watch.ts).
  The interactive early-sidecar path is still source-only and unproven either way.
