# 05: Mail survives crashes, Escape and reloads

**What to build:** No letter is lost or shown twice when a receiver crashes, the user presses Escape, or Pi reloads. A claimed letter is deleted only after a structured check finds it recorded in the receiver's transcript; leftover claimed letters are delivered again at session start and after each settle; after an Escape-stopped run they are recorded without starting a new turn; wakes wait while a manual compaction runs. Reuses the mechanism of ticket 02. Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 02 (Escape keeps a child's final result), 04 (Child messages its parent)

**Status:** ready-for-agent

- [x] Tests stop the receiver before injection, after injection but before recording, and after recording but before deletion; each case ends with exactly one recorded copy.
- [x] Escape during streaming with a queued letter: the letter is recorded once after the stopped run and starts no turn.
- [x] Reload before and after a claim: one consumer, no duplicate.
- [x] The transcript check matches the structured letter id, never a substring.
- [x] `no-session` children (in-memory sessions) are documented: a claimed letter dies with the process, and the sender was told only accepted.
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.

Not started (2026-10-27, orchestrator): blocked by ticket 02 (marked blocked after its third review round; see its Blocker line), directly or through tickets 05 and 08. The merged first slice (tickets 01, 03, 04, 06, 07, 09, 11) is at feat/comms 1e8e91aa7.

Implementer note (2026-10-27, comms-05): boxes 1 to 5 proven by real Pi SDK sessions (1.2.0 and 1.4.0) in `test/runtime/claimed-letter-recovery.test.ts` and the focused suites; evidence in `.scratch/subagent-comms/validation/05/`. Not done: the Herdr live extension of `scripts/test-live-herdr-comms-matrix.mjs` (escape scenario recording the cleared letter once, and a SIGKILL crash scenario). The worker stopped before it to stay inside its context budget; the orchestrator should run it or assign it.

Live note (2026-10-27, comms-05 part 3): the Herdr live proof is done. `scripts/test-live-herdr-comms-matrix.mjs` now runs `escape` in the ticket 05 form (a request steered into the running parent survives Escape: recorded once after the stopped run, no new run, before the next human prompt) and a new `crash` scenario (a claimed, unrecorded note survives SIGKILL of the child and `subagent_resume`: recorded once, one accepted receipt, inbox clean). Both pass with zai/glm-5.3:max and anthropic/claude-opus-5-5:high in Herdr; session facts in `.scratch/subagent-comms/validation/05/herdr-zai.txt` and `herdr-anthropic.txt`, results in `.scratch/subagent-comms/validation/matrix/README.md` ("Herdr scenarios").
