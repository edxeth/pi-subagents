# 06: Capture and hand back when a worktree child's run ends

Label: ready-for-agent
Status: done (0dbac29b0)
Blocked by: 04 (Handoff block and integration command), 05 (Frontmatter field, global default, and launching into a child worktree)

## Context

pi-subagents is a Pi extension that launches named subagents as separate Pi processes. This ticket is one slice of the child-worktree feature: a subagent whose agent definition sets `worktree: true` runs in its own Git worktree and hands back a branch; pi-subagents never writes the child's changes into the parent checkout.

Read these first, in this order: `AGENTS.md`, `README.md`, `.scratch/support-worktrees/plan.md` (v4, the design authority; decision numbers below refer to its section 5 and "AC" to its section 8), `docs/adr/0005-child-worktrees-hand-back-a-branch.md`, and the terms parent checkout, child worktree, launch snapshot, child branch, rescue branch, and integration in `GLOSSARY.md`. If this ticket, the plan, and the code disagree, stop and ask the maintainer before you deviate.

## Goal

When a worktree child's run ends, prove that it stopped, capture its work, append the handoff block to its result, and release the claim.

## Plan decisions

4 (handoff in the result), 6 (claim held for the whole run), 7 (proof of stop), 9 (capture and removal).

## Scope

- `src/runtime/` (result routing in `running-registry.ts` and `result-router.ts`, the background and interactive watchers): after the child's process is proven gone, capture (ticket 03) and append the handoff block (ticket 04) before the outcome is routed. An unproven stop (unconfirmed kill, failed pane close, surviving group member, exhausted shutdown budget) keeps the folder, and the outcome says so. Release the claim at the end.
- A worktree sidecar next to the child's session file (in `src/session/`, like the other sidecars), written after each capture: the last capture commit on the child branch and whether a handoff with changes was ever delivered (decision 6).
- Timeout report-only restart (`src/runtime/timeout-wrap-up.ts`): keep the claim and the state `restarting` through the gap; the restarted child runs in the worktree with the worktree env (`getResumeCwd` callers and `buildWrapUpEnv`).
- Parent exit: capture within the shutdown budget when proof is available; anything else stays for the sweep (ticket 09).
- Out of scope: `subagent_resume` (ticket 07).

## Acceptance criteria

- [ ] A background child and an interactive child (fake mux) that changed files deliver their report with the handoff block; the folder is removed and the branch exists.
- [ ] A child that changed nothing delivers "no changes"; no folder or branch remains.
- [ ] Each unproven-stop case keeps the folder and says why in the outcome.
- [ ] A timeout report-only restart runs in the worktree, keeps the claim, and is never captured in the gap.

## Tests

Mirror the touched owners under `test/runtime/`.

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
