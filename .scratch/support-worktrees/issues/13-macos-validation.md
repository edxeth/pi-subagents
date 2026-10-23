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

## Done when

- Results are recorded here, and this ticket's `Status:` line says `done`.
