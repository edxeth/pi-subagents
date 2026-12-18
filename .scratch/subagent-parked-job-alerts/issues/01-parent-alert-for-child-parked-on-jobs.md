# 01 Parent alert for a child parked on its background jobs

Blocked by: none

## Problem

A background child (`pi -p`) that ends its turn while an `exec_command` job still runs stays in its held run (`src/runtime/durable-turn.ts`) until every job ends. Its result does not reach the parent meanwhile, and no alert fires: idle alerts watch only a running top-level call (`src/runtime/idle-alerts.ts` `watchedCalls`, `IN_RUN_STATES`), and `exec_command` is in `UNWATCHED_TOOLS`.

Evidence (session scan 2026-12-18, `/home/devkit/.pi/artifacts/verifier/parked-job-scan-20261218-004134.md`): 29 parked jobs in 24 children since 2026-10-28; 14 parked 5-30 min, none over 30 min. One child was parked 30 min and then stopped by its `idle-timeout` with no report (`brutalist-fewer-and-faster`, 2026-12-16). One reviewer's final verdict was held 9.5 min. Several holds were the child's own intended wait for its job.

## Decisions (user, 2026-12-18)

- Alert the direct parent, not the job's owner. No self-wake (reviews by Astra and Fable: a self-wake weakens `idle-timeout`, leaf children have no alert pipeline, owners of moved jobs cannot stop them).
- The root session is never alerted about its own jobs.
- Pane (interactive) children with auto-exit are included.
- Trigger on how long the child has been parked, not on job log silence (servers and watchers are quiet by design; a printing server would never alert).

## Behavior

- **Parked**: a direct child whose state is `idle`, whose process is alive, and whose state file lists at least one running job. Covers background (`pi -p`) children (held by the durable turn) and pane children whose `autoExit` is on (`RunningSubagent.autoExit`, `src/types.ts`), whose auto-exit waits for their jobs (`src/tools/subagent-done.ts`, `runningJobCount`). A pane child without auto-exit waits for a person anyway and is not parked. The alert says a pane child runs in a visible terminal.
- **Clock**: the existing capped silence clock (`advanceSilence`, at most 4 s per 2 s poll), with a progress mark of generation, state and `lastActivityAt`. Job output does not reset it; any turn of the child does. The poll condition in `installAttentionAlerts` (`silenceCounts`) includes parked children.
- **Steps**: the child's idle-alert limit (`idle-alert` field or `PI_SUBAGENT_IDLE_ALERT`, default 10 min), then 3x and 9x. Off when the limit is off.
- **Declared job limits**: when every running job has a `timeout`, the earliest job end wakes the child anyway, so the first step waits for max(limit, min(time to the earliest job deadline + 60 s, 60 min)), as the foreground rule does. Needs the job's time limit in the state file's job record (`timeLimitMs` exists on `BackgroundJob`; add it to `ChildJob`, read per field).
- **Dedupe**: one chain per child and generation (key: session file, generation, `parked`), so a stopped and restarted job does not restart the steps. A new parked spell continues from the last step, as a foreground call does.
- **Budget**: shares the 4 idle alerts per task and their reserve for a first alert.
- **Delivery**: the existing pipeline: direct parent only, wakes an idle parent, recorded without a turn after Escape, none while the parent waits synchronously (`allowSteerDelivery`).
- **Text**: reason `parked` in `AttentionAlertDetails` (additive; a new value in stored session messages). Says the child finished its turn and waits for its jobs, so its result has not arrived; lists each running job (title, command line, running time, last output age and last lines, as data); names the next alert or that none comes. Options: wake it with `subagent_message` `kind: "request"` (it continues the held run) to stop the job and report; `subagent_kill` then `subagent_resume`; or wait. `subagent_status({ who, open: "<job id>" })` reads a job's log.

## Verification

- Unit: `test/runtime/idle-alerts.test.ts`, `src/runtime/test/idle-silence-properties.test.ts` (steps and budget as properties), state-file round trip for the new job field.
- Live: a parked-child scenario in `scripts/test-e2e-live-idle-alert.mjs` (child starts a `sleep` job and ends its turn), with the feature on and off (`idle-alert: off`), two model families named by the user; read parent and child JSONL.
- README: § Idle alerts (new reason, steps, budget) and the line "background jobs never alert".
- One independent review (new behavior across several modules, new stored reason value).
