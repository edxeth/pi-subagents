# 10: LLM-as-a-Verifier on the shared worktree mechanism

Label: ready-for-agent
Status: done (a8ec83fd6)
Blocked by: 04 (Handoff block and integration command), 09 (Leftover sweep at session start)

## Context

pi-subagents is a Pi extension that launches named subagents as separate Pi processes. This ticket is one slice of the child-worktree feature: a subagent whose agent definition sets `worktree: true` runs in its own Git worktree and hands back a branch; pi-subagents never writes the child's changes into the parent checkout.

Read these first, in this order: `AGENTS.md`, `README.md`, `.scratch/support-worktrees/plan.md` (v4, the design authority; decision numbers below refer to its section 5 and "AC" to its section 8), `docs/adr/0005-child-worktrees-hand-back-a-branch.md`, and the terms parent checkout, child worktree, launch snapshot, child branch, rescue branch, and integration in `GLOSSARY.md`. If this ticket, the plan, and the code disagree, stop and ask the maintainer before you deviate.

## Goal

Run LLM-as-a-Verifier attempts on the shared child-worktree mechanism and hand back the winner's branch instead of staging it.

## Plan decisions

16 (VF parity), and 2, 6 to 9, and 12 as they apply to attempts.

## Scope

- `src/vf/`: the parent takes one launch snapshot before starting the supervisor; attempts are created with `src/worktree/create.ts`, and their records name the run; every stopped attempt is captured; attempt folders stay while the run record is not final; the winner's branch is handed back with the ticket 04 block; runner-up branches stay.
- Remove `src/vf/apply.ts`, the clean-tree preflight, and the recursive-delete fallback; move what remains of `src/vf/worktrees.ts` into `src/worktree/`.
- Version the run record's integration semantics; render legacy staged outcomes as before; refuse a replacement supervisor and a verification retry for legacy runs with an error that names the run, its version, and what to clean by hand.
- The sweep keeps VF attempt folders while the run is not final, whatever the supervisor's process state.

## Acceptance criteria

- [ ] AC 10.
- [ ] Existing VF tests are updated or replaced, never deleted without replacement; `test/vf/apply-gate.test.ts` is replaced by handoff tests.

## Tests

`test/vf/`.

## Rules

- Follow `AGENTS.md`: ownership-based layout, `src/` files under 600 lines, tests under `test/` mirrored by ownership and registered in `test/test.ts`, identical behavior on Linux and macOS, no new dependencies without asking the maintainer.
- `src/worktree/` must not import Pi packages: the detached VF supervisor imports it.
- Git calls made by the parent process are asynchronous.
- Test first. Use real `git` in temporary repositories with `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`, so user configuration cannot change results. Process cases use fixture processes that the test starts and stops, never a model.
- Do not edit `README.md`; ticket 11 documents the feature.
- In a checkout without `node_modules`, run `bun install` first.

## Done when

- Every acceptance criterion above holds and has a test.
- `npm run verify` passes.
- The global workflow in `~/.pi/agent/AGENTS.md` was followed: test-first, final checks, and an approving clean-context review of the whole diff.
- The work is committed on `feat/support-worktrees` (read the commit skill first), and this ticket's `Status:` line says `done` with the commit id.
