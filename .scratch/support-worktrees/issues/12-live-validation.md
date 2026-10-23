# 12: Live validation on Linux

Label: ready-for-agent (ask the maintainer for two model refs from different families before any live run)
Status: open
Blocked by: 11 (Document child worktrees)

## Context

pi-subagents is a Pi extension that launches named subagents as separate Pi processes. This ticket is one slice of the child-worktree feature: a subagent whose agent definition sets `worktree: true` runs in its own Git worktree and hands back a branch; pi-subagents never writes the child's changes into the parent checkout.

Read these first, in this order: `AGENTS.md`, `README.md`, `.scratch/support-worktrees/plan.md` (v4, the design authority; decision numbers below refer to its section 5 and "AC" to its section 8), `docs/adr/0005-child-worktrees-hand-back-a-branch.md`, and the terms parent checkout, child worktree, launch snapshot, child branch, rescue branch, and integration in `GLOSSARY.md`. If this ticket, the plan, and the code disagree, stop and ask the maintainer before you deviate.

## Goal

Prove the feature with real Pi runs, as `AGENTS.md` requires for runtime behavior.

## Scope

Follow "Live behavior validation" in `AGENTS.md`: a private config root, temporary agent files, the `scripts/live-test-common.mjs` helpers, and this checkout's `src/index.ts`. Cover:
- a background child (`pi -p`) with `worktree: true`, then integration by a `worktree: false` subagent;
- an interactive child in Herdr (TUI): the handoff after the pane closes;
- two parallel children editing different files: both branches integrate;
- a resume after integration: the run's own range;
- the leftover sweep after killing the parent;
- the guard: a child told to edit a parent-checkout path is blocked and uses its worktree path;
- VF end to end (`npm run test:e2e-live-verified-fanout` with the VF e2e variables).
If you add a script under `scripts/`, add a matching `test:*` script to `package.json` (the Fallow rule in `AGENTS.md`).

## Acceptance criteria

- [ ] Each case is classified (duplicate, auxiliary, clean_yield) with session evidence, on two model families.
- [ ] Temporary agents, sessions, and environment variables are cleaned up.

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
