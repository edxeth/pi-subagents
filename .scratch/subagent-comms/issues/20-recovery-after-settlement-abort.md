# 20: An abort at settlement leaves the provider-error recovery armed

**What to fix:** The auto-exit child arms an autonomous recovery at `agent_end` when the run ends on a provider error (`src/tools/subagent-done.ts`): a retryable error starts the provider-error recovery windows (`src/tools/provider-error-recovery.ts`: a `continue` nudge, then an `error` verdict and a shutdown), and a context overflow starts the deadline on Pi's own compact-and-retry (`src/tools/pi-native-recovery.ts`). When the run is then aborted in `agent_before_settle` (Escape in the pane), Pi emits `agent_settled` with `aborted: true` and no second `agent_end`. That branch cleared the staged success and, in a pane, latched the operator takeover ("Auto-exit disabled"), but it cancelled neither recovery. At the recovery deadline the child still nudged itself, or wrote an `error` verdict and closed the pane the operator had taken over. README "Child lifecycle" says an interrupted child warns the operator and stays open.

Pre-existing: the same failure on the baseline before ticket 18 (`d15e32185`). Found by the ticket 18/19 reviews: Sol (`~/.pi/artifacts/reviewer/issue17-followups-sol-lifecycle-review-20261105-071544.md`, real SDK probe) and Fable (`~/.pi/artifacts/reviewer/issue17-followups-fable-evidence-review-20261105-072500.md`, recorder probe).

**Blocked by:** 18 (the aborted-settlement branch it adds).

**Status:** resolved

- [x] Regressions, red before the fix (`test/tools/subagent-done-recovery-supersede.test.ts`, "aborted settlement after an armed recovery"): a retryable provider error in a pane (no nudge, no shutdown, no verdict past every recovery window; the takeover status stays; `/auto-exit` re-arms and the next normal end closes with `done`), a context overflow in a pane (no verdict and no shutdown past the 180 s grace), and a retryable error in a `pi -p` child (no nudge, no shutdown; the session's shutdown reports the unrecovered error).
- [x] Fix: the aborted branch of `agent_settled` cancels both recoveries, as the aborted branch of `agent_end` does. It keeps the unrecovered error, so a shutdown without a later successful turn still reports `error`.
- [x] README: no change; the code now does what "Child lifecycle" states.

Resolution: Both recovery owners are cancelled at an aborted settlement in both surfaces. The overflow deadline moved to its own module (`src/tools/pi-native-recovery.ts`) unchanged, so `subagent-done.ts` stays under the 600-line cap. Evidence: `../validation/20-21/outcomes.md`. Combined-tree verification, independent review and validator evidence: `../validation/20-22-integration.md`.

Open at resolution (not changed by this ticket): an Escape while Pi's overflow compaction runs aborts the compaction's signal, which failed the run at once (then-existing behavior, "fails context-overflow errors when active Pi compaction aborts") before any `agent_settled`. Whether that abort is an operator takeover was not investigated here. Now resolved by ticket 23 (`23-compaction-abort-takeover.md`): in a pane that abort is an operator takeover, and a `pi -p` child keeps the immediate failure; the test of that name now runs as `pi -p`.
