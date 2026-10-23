# 09: Leftover sweep at session start

Label: ready-for-agent
Status: done (b5af9b8fb)
Blocked by: 02 (Ownership records, claim, and proof of stop), 06 (Capture and hand back when a worktree child's run ends)

## Context

pi-subagents is a Pi extension that launches named subagents as separate Pi processes. This ticket is one slice of the child-worktree feature: a subagent whose agent definition sets `worktree: true` runs in its own Git worktree and hands back a branch; pi-subagents never writes the child's changes into the parent checkout.

Read these first, in this order: `AGENTS.md`, `README.md`, `.scratch/support-worktrees/plan.md` (v4, the design authority; decision numbers below refer to its section 5 and "AC" to its section 8), `docs/adr/0005-child-worktrees-hand-back-a-branch.md`, and the terms parent checkout, child worktree, launch snapshot, child branch, rescue branch, and integration in `GLOSSARY.md`. If this ticket, the plan, and the code disagree, stop and ask the maintainer before you deviate.

## Goal

When a top-level session starts in a repository, save and remove leftover child worktrees whose children are proven gone, and report the rest.

## Plan decisions

6, 7, 8, 11 (sweep).

## Scope

- New `src/worktree/sweep.ts`, loaded only through a dynamic `import()`, scheduled from `src/subagents.ts` after `session_start` in top-level sessions only (never in a child) and off the startup path. It returns at once when `<git common dir>/pi-subagents/` does not exist, prints one line naming saved branches and kept folders with reasons, and deletes records folders whose worktree and branch are gone.
- VF attempts: until ticket 10 adds decision 16's rule, skip every child whose record names a VF run.

## Acceptance criteria

- [ ] AC 9.
- [ ] No added startup cost when the records folder does not exist; if you touch the startup import graph, measure as `AGENTS.md` describes.

## Tests

`test/worktree/sweep.test.ts` and the wiring tests that cover `src/subagents.ts`.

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
