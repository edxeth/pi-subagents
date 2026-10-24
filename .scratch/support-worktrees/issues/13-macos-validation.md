# 13: Validate on macOS

Label: ready-for-human
Status: open
Blocked by: 12 (Live validation on Linux)

## Context

pi-subagents is a Pi extension that launches named subagents as separate Pi processes. This ticket is one slice of the child-worktree feature: a subagent whose agent definition sets `worktree: true` runs in its own Git worktree and hands back a branch; pi-subagents never writes the child's changes into the parent checkout.

Read these first, in this order: `AGENTS.md`, `README.md`, `.scratch/support-worktrees/plan.md` (v4, the design authority; decision numbers below refer to its section 5 and "AC" to its section 8), `docs/adr/0005-child-worktrees-hand-back-a-branch.md`, and the terms parent checkout, child worktree, launch snapshot, child branch, rescue branch, and integration in `GLOSSARY.md`. If this ticket, the plan, and the code disagree, stop and ask the maintainer before you deviate.

## Goal

Confirm that Linux and macOS behave the same.

## Scope

On a Mac: `bun install`, `npm run verify`, and the ticket 12 cases (Herdr cases only if Herdr is installed). Check APFS cloning of `.worktreeinclude` copies, paths under `/private/var`, the BSD `ps` process-group listing, and a case-insensitive file system.

## Acceptance criteria

- [ ] Results are recorded in this file; every difference from Linux becomes a new ticket.

## Status note (2026-10-24)

The maintainer has no Mac, so this ticket stays open for a human with one. What the Linux suite already checks in macOS's place, so a Mac run should hold no surprises:

- Real-path comparison: the paths tests simulate `/var` and `/private/var` with a symlinked temporary folder (`test/worktree/paths.test.ts`, `test/worktree/sweep.test.ts`, the guard tests); every comparison in `src/worktree/` goes through real paths.
- BSD `ps`: the process-group listing and `ps -o pgid= -p <pid>` use options that Linux procps and macOS/BSD `ps` share (`src/runtime/process-group-liveness.ts`); output parsing accepts both formats.
- APFS cloning: `.worktreeinclude` copies use `COPYFILE_FICLONE`, which clones on APFS and copies elsewhere (`src/worktree/include.ts`); the tests cover the copy path, not the clone itself.
- Case-insensitive file systems: the snapshot pins `GIT_ICASE_PATHSPECS=0` for its `git add` call (`src/worktree/snapshot.ts`); the test for it has a branch that runs only on a case-insensitive file system.

On the Mac: `bun install`, `npm run verify`, then `npm run test:e2e-live-worktrees` and (with Herdr) `npm run test:live-herdr-worktree` with `PI_SUBAGENT_LIVE_MODEL` set, as ticket 12 did.

## Done when

- Results are recorded here, and this ticket's `Status:` line says `done`.
