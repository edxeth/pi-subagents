# 07: Resume a worktree child

Label: ready-for-agent
Status: done (87f9c11f2)
Blocked by: 06 (Capture and hand back when a worktree child's run ends)

## Context

pi-subagents is a Pi extension that launches named subagents as separate Pi processes. This ticket is one slice of the child-worktree feature: a subagent whose agent definition sets `worktree: true` runs in its own Git worktree and hands back a branch; pi-subagents never writes the child's changes into the parent checkout.

Read these first, in this order: `AGENTS.md`, `README.md`, `.scratch/support-worktrees/plan.md` (v4, the design authority; decision numbers below refer to its section 5 and "AC" to its section 8), `docs/adr/0005-child-worktrees-hand-back-a-branch.md`, and the terms parent checkout, child worktree, launch snapshot, child branch, rescue branch, and integration in `GLOSSARY.md`. If this ticket, the plan, and the code disagree, stop and ask the maintainer before you deviate.

## Goal

Make `subagent_resume` continue a worktree child in its worktree, recreating the folder from the child branch when needed.

## Plan decisions

6 (claim), 10 (resume).

## Scope

- `src/runtime/resume-service.ts`: definitions still resolve from the source cwd (`resolveResumeTargetCwd`).
- `src/launch/resume.ts` and `src/runtime/resume-delivery.ts`: `getResumeCwd` returns the worktree path plus the relative cwd for worktree children.
- `src/runtime/resume-env.ts`: the worktree env is rebuilt from the record.
- The decision 10 rules, including unlocking and pruning a missing locked registration under the claim.
- Read the worktree sidecar (ticket 06) to tell a child that never handed back changes (new launch snapshot) from a branch the integrator deleted (error), also after the sweep deleted the records folder.

## Acceptance criteria

- [ ] AC 7.
- [ ] After a resume, the next handoff reports the whole range and the run's own range (decision 4).
- [ ] A malformed worktree record fails closed with an error that names the session.

## Tests

Mirror the touched owners under `test/runtime/` and `test/launch/`.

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
