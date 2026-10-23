# 08: Child prompt note, guard, and process identity

Label: ready-for-agent
Status: in progress (guard matcher landed in 2f0b2fe88; child-side module pending)
Blocked by: 05 (Frontmatter field, global default, and launching into a child worktree)

## Context

pi-subagents is a Pi extension that launches named subagents as separate Pi processes. This ticket is one slice of the child-worktree feature: a subagent whose agent definition sets `worktree: true` runs in its own Git worktree and hands back a branch; pi-subagents never writes the child's changes into the parent checkout.

Read these first, in this order: `AGENTS.md`, `README.md`, `.scratch/support-worktrees/plan.md` (v4, the design authority; decision numbers below refer to its section 5 and "AC" to its section 8), `docs/adr/0005-child-worktrees-hand-back-a-branch.md`, and the terms parent checkout, child worktree, launch snapshot, child branch, rescue branch, and integration in `GLOSSARY.md`. If this ticket, the plan, and the code disagree, stop and ask the maintainer before you deviate.

## Goal

Tell a worktree child where it works, block tool calls aimed at the parent checkout, and record the child's process identity.

## Plan decisions

6 (the child writes `child.json` in `session_start`), 13 (note and guard).

## Scope

- New Pi-free matcher `src/worktree/guard.ts`: protected roots, path boundaries, real-path and `~/` forms, and the per-tool rules of decision 13 (codemode is covered through its nested calls, not its script text).
- A child-side module under `src/tools/`, loaded through `src/tools/subagent-done.ts`: the prompt note (worktree, parent checkout root, folders whose content is never saved, branch rules), the `tool_call` guard, and a `child.json` write on every `session_start`, including after a reload.

## Acceptance criteria

- [ ] AC 6.
- [ ] A reload in the child (`session_shutdown` then `session_start` in one process) leaves a correct `child.json` and never marks anything stopped.
- [ ] Children without a worktree get no note and no guard.

## Tests

`test/worktree/guard.test.ts` and the child-side tests under `test/tools/`.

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
