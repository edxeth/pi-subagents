# 05: Mail survives crashes, Escape and reloads

**What to build:** No letter is lost or shown twice when a receiver crashes, the user presses Escape, or Pi reloads. A claimed letter is deleted only after a structured check finds it recorded in the receiver's transcript; leftover claimed letters are delivered again at session start and after each settle; after an Escape-stopped run they are recorded without starting a new turn; wakes wait while a manual compaction runs. Reuses the mechanism of ticket 02. Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 02 (Escape keeps a child's final result), 04 (Child messages its parent)

**Status:** ready-for-agent

- [ ] Tests stop the receiver before injection, after injection but before recording, and after recording but before deletion; each case ends with exactly one recorded copy.
- [ ] Escape during streaming with a queued letter: the letter is recorded once after the stopped run and starts no turn.
- [ ] Reload before and after a claim: one consumer, no duplicate.
- [ ] The transcript check matches the structured letter id, never a substring.
- [ ] `no-session` children (in-memory sessions) are documented: a claimed letter dies with the process, and the sender was told only accepted.
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.

Not started (2026-10-27, orchestrator): blocked by ticket 02 (marked blocked after its third review round; see its Blocker line), directly or through tickets 05 and 08. The merged first slice (tickets 01, 03, 04, 06, 07, 09, 11) is at feat/comms 1e8e91aa7.
