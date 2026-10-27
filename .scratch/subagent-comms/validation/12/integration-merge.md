# Ticket 12: integration merge of feat/comms (ticket 08) before the closure review

Merge commit 6d124a642: feat/comms 949b084fe (ticket 08 merged as be7ecaa0e, `npm run verify` 3238 pass there) into comms/12 at 30cd9f522.
bun.lock and package.json changed, so `bun install` ran; the node_modules Pi is now 1.4.0.

## Conflicts and resolutions

- `src/runtime/message-envelope.ts`, `replyHint`: 08's question hint for a child's question comes first. 12's request hints by relation (child, parent, any other member) follow it. A question from any other relation never reaches a receiver: the sender's tool refuses it.
- `src/tools/subagent-message.ts`, the tool options: both are kept, `ledger` (12: sideways budget, metadata log, last names) and `askParent` (08). The execute body merged by itself. The check order is the ADR's:
  1. The sender's `message-to` (`sendingRuleRefusal`), then `outgoingMessageRefusal`, which holds every-kind checks (reply id, size) and "a question goes only to the parent".
  2. The sideways budget (it charges nothing for the parent).
  3. `askParent`, which holds the one-open-question check and the path.
- `src/tools/child-messaging.ts`: 12's version (tree membership, `resolveTreeRecipient` with the kind, the ledger), plus 08's `outcome` parameter, `askParent: createAskParent(outcome, () => parentProcessGone(env))` and its imports. 08's local `resolveAddress`/`ChildReach` are dropped: the directory resolves `parent`, `root`, the parent's id and its tree path to the same member with relation `parent`.
- `src/runtime/message-receiver.ts`: both import sets (12: `launchedTreeDirectory`; 08: `noteShownLetter`, `declineQuestion`, `noteAcceptedQuestion`, `recoveredLetter`). The rest merged by itself.
- These files merged without conflicts and were checked: README.md, GLOSSARY.md, test/test.ts (08 removed `caller-ping.test.ts` and added its four suites; 12's suites stay), package.json (08's version, Pi 1.4.0 and two `test:*` scripts), `src/runtime/claimed-letter-recovery.ts`, `src/runtime/message-rules.ts`.

## Changes the merge needed beyond the conflict markers

- Type: 12's receiver gives intake an `EnvelopeRelation` (adds `descendant` and `sibling`). 08's `question-intake.ts` (`QuestionSender`) and `open-question.ts` (`noteShownLetter`) took `MemberRelation`. They now take `EnvelopeRelation` from `tree-view.ts`. Only `child` (decline a question) and `parent` (an answer closes the open question) matter there, so the behavior is the same.
- Type: 08's `SendReceipt` verdict includes `declined`. The metadata log entry and the ledger's `SentMessage` now accept `declined`, and `readVerdict` reads it.
- Test, `test/tools/tree-messaging.test.ts`, "a parent that is not running":
  - The temporary "questions to your parent are not supported yet" assertion is replaced.
  - A question to an exited parent under `parent`, the parent's id and `root/lead`, and to `root` when the top-level session is the exited parent: no "has ended" refusal. Each takes 08's path. With `PI_SUBAGENT_PARENT_PID` naming a dead process, the result is "Your parent cannot answer while you run (your parent has no running process)", and nothing is written to the parent's inbox. There is one asker per address, one after the other: the open question is per process.
  - A question from a child with `message-to: all` to `root` (its grandparent): refused with "a question goes only from a child to its own parent", after the sender's rules.
  - `PI_SUBAGENT_PARENT_PID` is added to the test's environment keys.
- README, "Asking the parent a question": the parent's id, its tree path, or `root` (for a top-level parent) name the same member as `parent`. A question goes to the parent also when that parent has ended.

## Evidence

- `merge-green.txt`: 530/530 in 57 files, `--test-concurrency=1`, PI_SUBAGENT_* unset, Pi 1.4.0.
  - Every suite that imports a conflicted or changed module of the merge.
  - The suites the orchestrator named.
  - The round-3 list.
- Fast checks: typecheck, lint, format:check, check:dead-code and size all pass. The pre-commit hook passed on the merge commit.
- `merge-live-glm.txt`, `merge-live-glm/`: `npm run test:e2e-live-tree-message -- grandchild:on siblings:on` with `zai/glm-5.3:max`.
  - Grandchild passes in 63 s and siblings in 60 s; 44 PASS, 0 FAIL.
  - The root record is the harness's (pid, `exited`).
- `merge-live-question-glm.txt`: `npm run test:e2e-live-question -- on` with `zai/glm-5.3:max`, 14/14 checks, 35 s.
  - The child's question to its parent in a sync wait is declined unshown and ends the run as "needs input".
  - The resume with the answer finishes with the code word.
  - The child's tool resolved `parent` through the tree directory.

## Questions in the metadata log (orchestrator decision, after the merge)

The open point of the merge was that `askParent` did not write the metadata log. The orchestrator decided: the ADR's metadata log holds every message, questions included. The rule for a question's verdict:

- When a letter was written, the log has the verdict its receipt gave: `accepted` (live), `queued` (no receipt within the wait, or a receipt that could not be read while the letter is out), `declined` (the parent's receiver declined it), `dropped` (intake dropped it).
- A question the sender's checks refused is `refused`. That covers the rules and the target, which were already logged before `askParent`, and now also the one-open-question check. A call stopped before the parent took the letter, so that the letter was taken back, is also `refused` with no id.
- Ask and end without a letter (the parent process is gone, also when the letter was taken back after the parent exited during the wait) is `declined` with no id and the detail `no running parent process`. This is the same verdict a receiver gives when it cannot answer live, and the ADR defines no other.

Implementation:
- `questionLog(path)` in `src/runtime/question-sender.ts` gives the entry for each path. The paths now carry what it needs: `letter` on ask-and-end, `verdict` and `id` on refused, `messageId` on unresolved.
- `createAskParent` writes the entry through a `log` callback that `subagent-message.ts` binds to the sender's ledger.
- The log entry and the ledger have an optional `detail`; `log.jsonl` lines without one carry no key.
- README: the tree directory paragraph says this.

A question whose letter could not be written at all (an I/O error, so nothing was sent) is not logged: the tool call fails with that error.

Evidence: `question-log.txt`.
- Red: the new tests against the merge commit's src.
- One mutation, caught: the parent-gone path marking a letter as written.
- Green: 193/193 in 20 files, run twice (before and after two lint-only rewrites).
- Tests:
  - `test/runtime/question-sender.test.ts`: a unit case per path.
  - `test/session/tree-directory.test.ts`: `declined` with its detail round-trips.
  - `test/tools/child-question.test.ts`, through the real tool: the no-letter case logs `declined` / `no running parent process` / no id, and a dropped then an accepted question log `dropped` and `accepted` with their letter ids.
