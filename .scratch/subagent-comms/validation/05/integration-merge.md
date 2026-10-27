# Ticket 05: integration merge of feat/comms (cbf8f0688, tickets 10 and 02) into comms/05 (29a3300ce)

Date: 2026-10-27. `git merge feat/comms`; `bun install` after it (package.json gained two live `test:*` scripts; no dependency change).

## Conflicts and how each was resolved

- `src/runtime/receiver-delivery-state.ts` (code conflict in `activity()`; the module comments merged automatically and were then edited into one text).
  - Ticket 05 side: `running` was a local flag (`agent_start` until the receiver's `agent_settled`); `activity()` returned `idle` when Pi is idle, otherwise `running` only with that flag and a live, not aborted `ctx.signal`, otherwise `held`.
  - Ticket 10 side: the flag became the per-consumer unsettled-run gate (`trackUnsettledRun`, kept in the reload slot, keyed by session id; the stopped latch is set in its `settled` callback). `activity()`: unsettled and idle, `held`; unsettled and busy, `running`; settled, `idle` or `held`.
  - Resolution, both rules: compacting, `held`; settled, `idle` when Pi is idle, otherwise `held`; unsettled and idle, `held` (ticket 10: no wake before the settle reaches the receiver, which may report an Escape); unsettled and busy, `running` only with a live, not aborted signal, otherwise `held` (ticket 05: steer only into a live agent loop). Ticket 10's local `running` removal and its single `agent_settled` path are kept; ticket 05's live-signal rule replaces the bare `running` flag.
  - The comment now names the unsettled-run gate as the evidence of a run, states the idle-but-unsettled hold and why, keeps the live-loop paragraph, and says the stopped latch is set in the step that opens the gate.
- `test/support/receiver-sdk-session.ts`: ticket 05 added options (`before`/`after` extensions, `persisted`, `crash`, `pollIntervalMs`, `pressEscape`, `letterIdsInFile`); ticket 10 added `holdSettle` (an extension loaded before the receiver whose `agent_settled` handler waits). Both kept. Extension order: `options.before`, then the `holdSettle` extension, then the receiver with `options.pollIntervalMs ?? POLL_MS`, then `options.after`. The `crashed` and `settleGate` variables are both kept.
- `test/test.ts`: both registrations kept (`claimed-letter-recovery.test.ts`, then `unsettled-run.test.ts`).
- No conflict in `src/runtime/message-receiver.ts`, `test/support/messaging-slots.ts` or `test/runtime/message-receiver-delivery-state.test.ts` (auto-merged). The receiver's `agent_settled` handler (recovery of due letters) is registered after `trackDeliveryState`, so the gate is open and the stopped latch set when the recovery runs, as before the merge.

## Behavior a test pinned that the merge changes

- `test/runtime/claimed-letter-recovery.test.ts`, "another extension loaded before the receiver: a request claimed while agent_settled handlers run wakes once and is recorded once". Ticket 05 pinned that the request is claimed and wakes inside the settle interval (two runs when the settling prompt returns). With ticket 10's gate, the receiver's run is still unsettled while the earlier extension's handler waits, so the request waits in the inbox and wakes only after the receiver's own settle. This is ticket 10's contract ("no wake while a run is unsettled") and ticket 10's tests pin it for the Escape case (`message-receiver-delivery-state.test.ts`, "records a request that arrives while an earlier settle handler of an Escaped run waits"). The test now asserts, for the `before` order, one run when the settling prompt returns, then the same receipt ("idle; this request starts a turn"), then exactly one wake and one recorded copy. The `after` order keeps the original assertion (the wake runs inside the settle). The test's contracts (one wake, one recorded copy, no early record check) are unchanged. Before the edit it failed with `2 !== 3` (only the second run when the prompt returned), which shows the gate is in effect; the edited branch passed 5 runs out of 5.
- Ticket 10's "running while unsettled and busy" now also needs a live abort signal. No ticket 10 test depends on a signal-less running state (all suites pass).

## Results (every `PI_SUBAGENT_*` unset)

- `test/runtime/claimed-letter-recovery.test.ts` on node_modules Pi 1.2.0: 17/17 pass (`merge-recovery-node-modules-pi.txt`).
- The same on installed Pi 1.4.0 (`--import ./.scratch/subagent-comms/validation/02/pi-1.4.0-hooks/register.mjs`): 17/17 pass (`merge-recovery-pi-1.4.0.txt`).
- The 18 suites from the brief's grep, on 1.2.0: 150 tests, 29 suites, 150 pass, 0 fail (`merge-suites.txt`, which lists the files).
- Extra: message-receiver-delivery-state, unsettled-run, steer-survives-escape and attention-alerts-escape on Pi 1.4.0: 61/61 pass (`merge-real-sessions-pi-1.4.0.txt`).
- Fast checks (typecheck, lint, format:check, check:dead-code, size): all exit 0 (`merge-fast-checks.txt`).
- Not run: `npm test`, `npm run verify`, coverage and the quality gate (they belong to the orchestrator). The Herdr scenarios were not rerun on the merged tree.
