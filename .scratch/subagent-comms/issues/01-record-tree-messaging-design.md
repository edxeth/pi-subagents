# 01: Record the tree-messaging design

**What to build:** An ADR and glossary entries turn the design in `.scratch/subagent-comms/design.md` section 0 into the contract every later ticket follows: the transport (one inbox folder per member beside its session file; claim, then delete only after the receiver's transcript records the letter), identity (member id from the session file path; tree identity persisted so a resumed top-level session rejoins its tree), the cooperative same-user trust boundary (runtime-written envelope, no user authority, slash commands inert), the rules truth table for `message-to` / `message-from`, terminal-outcome precedence, receipt meanings, budgets and their task scope, the observation boundary (own descendants only, event-written state file), and what is out of scope.

**Blocked by:** None (can start immediately).

**Status:** done

- [x] The ADR states each decision with its reason and the rejected alternatives: Unix sockets, a parent relay, Pi RPC mode, LLM summaries, observation frontmatter (cut by the user for now), a `caller_ping` alias (rejected by the user).
- [x] The rules truth table covers: positive selectors union; any matching exclusion denies; a list of only exclusions narrows the defaults (`parent, children`); `none` stands alone; an empty value is rejected; unknown agent names and agents named like a keyword fail the load; the top-level session's own side is `all` but never bypasses the receiver's `message-from`.
- [x] The outcome precedence table lists every way a run can end (normal end, `subagent_done`, an open question on each of its two paths, operator takeover, the timeout wrap-up run, a timeout kill, a crash) and names the single winner of each.
- [x] Receipt meanings are defined: accepted (claimed, shown at the receiver's next step), queued (not claimed yet), dropped (receiver refused, with the budget or rule named), refused (sender-side rule or address); never "delivered" or "read".
- [x] `GLOSSARY.md` gains: subagent tree, tree member, tree message, inbox, receipt, task, run, wake, observation; in the existing style.
- [x] `.gitignore` gets the `!docs/adr/<file>` line for the new ADR (AGENTS.md rule).
- [x] No source change.

Resolution: done. Merge commit 3bdf3db5a on feat/comms (ADR docs/adr/0006-tree-members-message-through-file-inboxes.md, GLOSSARY.md, .gitignore). Review: ~/.pi/artifacts/reviewer/comms-01-review-20261026-210529.md (APPROVE after one repair round, tree b06d487f). Evidence: .scratch/subagent-comms/validation/01/ (fast-checks.txt, verify-3bdf3db5a.log: 2815 pass, 0 fail). Final adversarial reviews on the whole branch: ~/.pi/artifacts/reviewer/comms-final-astra-20261027-021409.md and comms-final-fable-20261027-022424.md (both APPROVE, tree 1c7ffc665cc39b7b6c5a56840ad6eae858c9f606).
