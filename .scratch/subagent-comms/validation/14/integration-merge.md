# Ticket 14: integration merge of feat/comms (ticket 12)

Branch `comms/14-wait-for-answers-live` at af374c115 merged feat/comms 851224cd1 (ticket 12 merged as 4e534476b, plus its verify log). The merge commit is e6ab92c4a. A second merge, 79d7262cf, brought in 4e9ddf27f ("docs(issues): close ticket 12"), which feat/comms gained during this work. It changed only the ticket 12 issue file and had no conflict.

`package.json` gained only ticket 12's `test:e2e-live-tree-message` script, and `bun.lock` did not change, so `bun install` was not needed.

## Conflicts and resolutions

- `src/runtime/message-envelope.ts`: the merged file keeps ticket 12's header (`HEADER_RELATION`, the sender's tree path, relation-specific request hints). Ticket 14's optional `standing` argument then adds the "Late reply" or "already answered" line under that header. Both imports are kept (`ReplyStanding`, `EnvelopeRelation`). The module comment names the standing line.
- `src/runtime/message-receiver.ts`: both import sets are kept. Ticket 12's `knownSenderOf` (relation from the tree directory) feeds ticket 14's `replyStanding`, the wake promotion of the awaited answer (`answersAwaitedQuestion`), and the wake-budget exemption (`answersOpenQuestion`). Ticket 12's question intake and logging hooks (`noteAcceptedQuestion`, `declineQuestion`) are unchanged. The module comment says how the answer and the marked replies are handled.
- `src/runtime/open-question.ts`: `noteShownLetter` keeps ticket 14's body (the answered map, the settle listeners) and uses ticket 12's `EnvelopeRelation`. `answersOpenQuestion` and `answersAwaitedQuestion` also take `EnvelopeRelation`. The same type change was made in `src/runtime/reply-standing.ts` (no conflict there, but it had to follow).
- `src/tools/child-messaging.ts`: ticket 12's tree resolution (`resolveTreeRecipient`, the tree sources, the send ledger) replaces the old `ChildReach` and `resolveAddress`. Ticket 14's `waitHint`, the `subagent_wait_answer` registration for background children, and the `deadlineMs` parameter are kept. `askParent` takes ticket 12's `parentSessionGone(directory, parentInbox, env)` (`parent-presence.ts` decides the path) and ticket 14's wait hint.
- `src/tools/child-question.ts`: the doc names `parent-presence.ts`, and the `waitHint` parameter is kept.
- `test/support/child-question.ts`: both env keys are kept (`PI_SUBAGENT_REPLY_DEADLINE`, `PI_SUBAGENT_TREE_DIR`).
- Auto-merged and checked: `README.md` and the ADR 0006 Budgets and Questions text (the Wakes row carries the exemption clause), `GLOSSARY.md` (ticket 14's Reply deadline and Late reply entries next to ticket 12's text), `test/test.ts`, `package.json`.

## A defect from the ticket 14 branch, found and fixed in the merge

Five exact tool-allowlist assertions still expected the narrowed allowlist without `subagent_wait_answer`. Since ticket 14, `src/tools/policy.ts` adds the tool to every narrowed allowlist unless `deny-tools` names it; `test/tools/tool-policy.test.ts` pins that rule. These suites failed on af374c115 before the merge too (checked in a temporary worktree of af374c115: herdr-interactive-launch 7 pass / 1 fail, builtin-extension-launch 23/1, config 46/2). The expected values now include the tool, in:

- `test/launch/herdr-interactive-launch.test.ts`
- `test/launch/builtin-extension-launch.test.ts`
- `test/launch/config.test.ts` (4 values)
- `test/runtime/resume-grant.test.ts` (2 values)

These suites now pass: herdr-interactive-launch 9/9, builtin-extension-launch 24/24, config 48/48, resume-grant 149/149.

## Focused suites after the merge (every `PI_SUBAGENT_*` variable unset, one file at a time)

| Suite | Pass | Fail |
| --- | --- | --- |
| `test/agents/message-rule-fields.test.ts` | 16 | 0 |
| `test/launch/child-message-tool-launch.test.ts` | 3 | 0 |
| `test/launch/herdr-interactive-launch.test.ts` | 8, then 9 after the allowlist fix | 1, then 0 |
| `test/launch/reply-deadline-launch.test.ts` | 5 | 0 |
| `test/launch/sibling-roster.test.ts` | 4 | 0 |
| `test/runtime/claimed-letter-recovery.test.ts` | 22 | 0 |
| `test/runtime/message-budgets.test.ts` | 11 | 0 |
| `test/runtime/message-envelope.test.ts` | 7 | 0 |
| `test/runtime/message-receiver-delivery-state.test.ts` | 10 | 0 |
| `test/runtime/message-receiver-exit.test.ts` | 2 | 0 |
| `test/runtime/message-receiver-identity.test.ts` | 8 | 0 |
| `test/runtime/message-receiver-no-session.test.ts` | 3 | 0 |
| `test/runtime/message-receiver.test.ts` | 18 | 0 |
| `test/runtime/message-rules-enumeration.test.ts` | 6 | 0 |
| `test/runtime/parent-inbox-receiver.test.ts` | 17 | 0 |
| `test/runtime/parent-presence.test.ts` | 4 | 0 |
| `test/runtime/question-sender.test.ts` | 6 | 0 |
| `test/runtime/reply-standing.test.ts` | 8 | 0 |
| `test/runtime/root-messaging-ownership.test.ts` | 4 | 0 |
| `test/runtime/terminal-outcome-precedence.test.ts` | 15 | 0 |
| `test/runtime/tree-addressing.test.ts` | 12 | 0 |
| `test/runtime/wait-question-cycle.test.ts` | 4 | 0 |
| `test/session/root-owner.test.ts` | 9 | 0 |
| `test/session/task-budget-sidecar.test.ts` | 5 | 0 |
| `test/session/tree-directory.test.ts` | 6 | 0 |
| `test/tools/answer-hold.test.ts` | 7 | 0 |
| `test/tools/answer-wait-process.test.ts` | 3 | 0 |
| `test/tools/child-question.test.ts` | 21 | 0 |
| `test/tools/question-batch-session.test.ts` | 3 | 0 |
| `test/tools/question-outcome.test.ts` | 22 | 0 |
| `test/tools/subagent-message-tool.test.ts` | 8 | 0 |
| `test/tools/tool-policy.test.ts` | 36 | 0 |
| `test/tools/tree-messaging.test.ts` | 10 | 0 |
| `test/tools/verifier-target-refusal.test.ts` | 1 | 0 |
| `test/tools/worktree-child.test.ts` | 18 | 0 |

`test/tools/tree-messaging.test.ts` completed all 10 cases. `test/runtime/message-targets.test.ts` is gone: ticket 12 deleted it.

Also run, to look for the allowlist defect beyond the listed suites:
- every `test/launch/*.test.ts` file (33 files) and `test/agents/registration-gating.test.ts`: all pass after the fixes;
- `test/session/session.test.ts` 33/33, `test/tools/child-messaging.test.ts` 6/6, `test/runtime/resume-grant.test.ts` 149/149.

Fast checks: `typecheck`, `lint`, `format:check`, `check:dead-code` and `size` all pass. The pre-commit hook passed on the merge commit. `npm run verify` was not run here; the orchestrator runs it.

## Live runs on the merged tree (zai/glm-5.3:max, on-mode)

- `npm run test:e2e-live-wait-answer -- reply deadline sigterm` (`merge-live-glm.txt`): 16/16 checks.
  - reply: the wait returned with the answer, exit 0, sidecar `done`, and the report names the code word.
  - deadline: the wait ended at the reply deadline, exit 0 with no signal, and the sidecar is `ping` with the question.
  - sigterm: exit 143 in 77 ms, sidecar `done`.
- `npm run test:e2e-live-tree-message` (`merge-live-tree-glm.txt`, mode on): grandchild passed (105 s) and siblings passed (37 s), with 44 PASS lines and every pair `clean_yield`.
