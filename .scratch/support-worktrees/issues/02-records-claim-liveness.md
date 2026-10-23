# 02: Ownership records, claim, and proof of stop

Label: ready-for-agent
Status: done (1b6aef67b)
Blocked by: 01 (Worktree core)

## Context

pi-subagents is a Pi extension that launches named subagents as separate Pi processes. This ticket is one slice of the child-worktree feature: a subagent whose agent definition sets `worktree: true` runs in its own Git worktree and hands back a branch; pi-subagents never writes the child's changes into the parent checkout.

Read these first, in this order: `AGENTS.md`, `README.md`, `.scratch/support-worktrees/plan.md` (v4, the design authority; decision numbers below refer to its section 5 and "AC" to its section 8), `docs/adr/0005-child-worktrees-hand-back-a-branch.md`, and the terms parent checkout, child worktree, launch snapshot, child branch, rescue branch, and integration in `GLOSSARY.md`. If this ticket, the plan, and the code disagree, stop and ask the maintainer before you deviate.

## Goal

Implement the per-child records folder, the exclusive claim, and the rule that decides when a process is proven gone.

## Plan decisions

6 (records and claim), 7 (proof of stop).

## Scope

- New `src/worktree/record.ts`: the folder `<git common dir>/pi-subagents/<child id>/`; `record.json` (only the owner writes, through a temporary file and rename); `child.json` (only the child writes); `claim/` created complete (a temporary folder with `owner.json`, renamed into place) and taken over only under the exclusive `takeover/` folder with re-validation, exactly as decision 6 specifies; errors that name a leftover `takeover/` folder or an unreadable claim and say how to clear it; absolute paths from `git rev-parse --git-common-dir`; deletion of a records folder once its worktree and branch are gone (used by ticket 09).
- New `src/worktree/liveness.ts`: decision 7 (`process.kill(pid, 0)` reports `ESRCH`, and the process-group listing shows no member of the recorded group). Reuse `src/runtime/process-group-liveness.ts`; if it imports Pi packages, move its portable part into a Pi-free module first.
- Out of scope: when the runtime takes or releases claims (tickets 05 to 09).

## Acceptance criteria

- [ ] Of two concurrent claim attempts, exactly one succeeds.
- [ ] Two contenders that both judged one claim stale: exactly one takes over, and the other never replaces the new claim. Test this interleaving explicitly.
- [ ] A leftover `takeover/` folder is never removed automatically, and the error names it.
- [ ] No takeover when the holder is alive, answers with a permission error, cannot be listed, or has no PID or process group in its claim.
- [ ] A dead group leader with a living member of its process group is not proven stopped.
- [ ] A reader never sees a partial record; `child.json` rewrites keep only the latest identity.

## Tests

`test/worktree/record.test.ts` and `test/worktree/liveness.test.ts`, with fixture processes (for example `node -e` sleepers in their own process group) that the test starts and kills.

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
