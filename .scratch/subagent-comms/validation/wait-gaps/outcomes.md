# Wait gaps (issue 01 of the messaging follow-ups, 2026-10-28): outcomes and evidence

Two commits on `fix/comms-issue-1`, each reviewed by an independent clean-context reviewer (openai/gpt-6-astra), with
`npm run verify` and the changed-line coverage report passing on the reviewed tree:

- Gap A, commit `e8e92a9fc` (tree 356688f9…): a `request` (or a child's `question`) from an allowed sender ends a
  background child's `subagent_wait_answer`; a `note` waits. The question stays open with its deadline; the model may
  wait again. A waking letter passes a full delivery window; a wake still queued by Pi when the model calls the tool again
  returns that call at once; the receipt names the awaited question. Review: `~/.pi/artifacts/reviewer/wait-gap-a-20261028-213726.md`.
- Gap B (the commit after this file): while a child waits, in the tool or holding its pane, it re-checks its parent's
  presence every 2 s; two readings in a row without a running parent end the run as "needs input" with the question.
  Review: `~/.pi/artifacts/reviewer/wait-gap-b-*.md` (see the commit message for the exact file).

Design review before implementation (adversarial, same reviewer): `~/.pi/artifacts/reviewer/wait-gaps-design-20261028-204038.md`.
User decisions (ask_user, 2026-10-28): request wakes and note waits, from any allowed sender; presence re-check on both wait
paths; two commits; live validation with anthropic/claude-haiku-5-5:high and openai/gpt-6-luna:high.

## Red-green and mutation evidence

- Gap A: `test/tools/answer-wait-process.test.ts`, "a request from the parent ends the wait and the child waits again"
  (its first form) on e6bd0a96c: "Timed out waiting for the model request after the request letter" (the wait never ended on
  the request); green on the Gap A tree in both steering modes.
- Gap B: the same suite's "the parent's process exits during the wait" run against a copy of e6bd0a96c:
  `red-green/gap-b-red-on-e6bd0a96c.log` (1 fail: "the pi -p child did not exit within 12000 ms after its parent's process
  exited"); green on the Gap B tree (`npm run verify`: 3451 tests, 3446 pass, 5 skipped).
- Deliberate mutation of `src/runtime/parent-presence-watch.ts` (a third reading needed instead of two), in a throwaway copy:
  `red-green/gap-b-mutation.log`: 3 failures across the watch, the hold and the wait-tool suites, and the wait-tool suite's
  parent-gone case hung until cancelled. The mutation never existed in the reviewed tree.

## Live runs (real models)

Script: `live/wait-gaps-live.mjs.txt` (written for this task by a worker, stored as text so the repository's lint does
not run on an evidence artifact; the runnable copy was `/tmp/wait-gaps-live/wait-gaps-live.mjs`, not registered in
`package.json`; its design is in `~/.pi/artifacts/worker/pi-subagents-wait-gaps-live-script-20261028-211403.md`). Both scenarios, both Pi steering modes (`all`, `one-at-a-time`), `parent-gone` under both close policies,
against the Gap B tree, with every inherited `PI_SUBAGENT_*` variable unset:

```bash
env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') PI_SUBAGENT_LIVE_MODEL=<ref> \
  node /tmp/wait-gaps-live/wait-gaps-live.mjs --checkout=<worktree> --evidence=<dir>
```

- `request-wakes`: the root (live model) launches `schema-asker` (live model), which asks which schema version to import and
  waits; the root is told not to reply but to send a `request` ("send me a note saying 'read', then wait again"); on the
  child's note the root replies with `reply_to`; the child finishes.
- `parent-gone`: the same launch; once the question is accepted and the child waits, the script SIGKILLs the root.

| Model | Steering | Scenario | Result | Facts from the session JSONL |
| --- | --- | --- | --- | --- |
| claude-haiku-5-5:high | all | request-wakes | pass | first wait ended on the request after 2514 ms ("arrived while you waited"); receipt "waiting for your answer to m-…; this request ends its wait"; second wait answered; sidecar done |
| claude-haiku-5-5:high | all | parent-gone, terminate / continue | pass / pass | child ended 3956 ms / 4587 ms after the SIGKILL; sidecar ping with the question; exit 1 (Pi's EPIPE into the dead root's pipe) / 0 |
| claude-haiku-5-5:high | one-at-a-time | request-wakes | pass | first wait ended after 2607 ms; sidecar done |
| claude-haiku-5-5:high | one-at-a-time | parent-gone, terminate / continue | pass / pass | 3980 ms / 4568 ms |
| gpt-6-luna:high | all | request-wakes | pass (rerun) | first run: the request reached the child between tool calls (receipt "(working)"), the wait returned at once through the queued-wake path ("is still queued for you", 4 ms) and the child completed; the script's check accepted only the live-wake text, widened, rerun passed through the live path (766 ms) |
| gpt-6-luna:high | all | parent-gone, terminate / continue | pass / pass | 4026 ms / 4629 ms |
| gpt-6-luna:high | one-at-a-time | request-wakes | pass | first wait ended after 398 ms; sidecar done |
| gpt-6-luna:high | one-at-a-time | parent-gone, terminate / continue | pass / pass | 3908 ms / 4670 ms |

Output: `live/haiku-output.txt`, `live/luna-output.txt`, `live/luna-rerun-output.txt`. Per run: `live/<model>/<steering>/<scenario>-<policy>/`
(root and child JSONL, timelines, markers, `summary.json`). Model adherence was complete in every run: no step of the
scenario was skipped by either model. The "processes the script had to kill at the end" notes in `parent-gone` runs are the
script's cleanup racing the child's own exit after it wrote its exit record (a SIGKILLed root reaps nothing).

## Final checks

- Gap A: `npm run verify` 3445 tests, 3440 pass, 5 skipped (`final-checks/gap-a-verify.log`); changed-line coverage over the
  7 changed `src/` files: 305/305 changed executable lines covered (`final-checks/gap-a-gate-report.json`).
- Gap B: `npm run verify` 3451 tests, 3446 pass, 5 skipped (`final-checks/gap-b-verify.log`); changed-line coverage over the
  7 changed `src/` files: pass; `endAtReplyDeadline`'s wrapper lines are covered only by the real-process deadline test,
  which the in-process coverage run does not instrument (`final-checks/gap-b-gate-report.json`).

## Follow-up commits (same day, after the user asked for nothing to stay open)

- Issue 16 (`.scratch/subagent-comms/issues/16-wait-after-closing-cutoff.md`), closed: a wait that starts in the request the
  closing cutoff added reopens the inbox (`InboxReceiver.reopenForWait`, the mechanism a durable-turn continuation uses), so
  a question asked that late gets its answer; the next boundary cuts off again. Real-process regression in
  `test/tools/answer-wait-process.test.ts` ("a question asked in the request after the closing cutoff can still be waited
  for"): a fixture extension loaded before the child extension writes a note in its `agent_before_settle` handler, so the
  cutoff drains it and adds a request; red before the fix (the run ended at the 8 s reply deadline, 5 model requests), green
  after (6 requests, sidecar `done`). The wake and one-shot predicates moved to `src/runtime/receiver-wake-rule.ts`.
- The duplicate check now fingerprints the kind too: the same text as a `request` after a `note` is an escalation (it wakes
  an idle receiver and ends a wait for an answer where the note did not), not a repeat. `test/runtime/delivery-pacing.test.ts`
  (red before: the request was dropped as a duplicate).
- The interactive hold's parent-gone path verified live: `scripts/test-live-herdr-wait-answer.mjs parent-gone` (new
  scenario; a Herdr TUI parent and an interactive auto-exit child on anthropic/claude-haiku-5-5:high). The harness
  SIGKILLs the parent's Pi while the child waits; the child's run ended 2818 ms after the kill, its sidecar
  (`ping`, the question and the last report) 2761 ms after it, its Pi process exited 3005 ms after it; no `subagent_done`,
  no completed result. 11/11 checks in run 2 (`live/hold-haiku/parent-gone-run2.log`, evidence in
  `live/hold-haiku/parent-gone-run2/`); run 1 found that the child's Herdr tab stays open after its Pi exited, because
  only a live parent closes a child's pane (`live/hold-haiku/parent-gone-run1.log`; the scenario now records that, and the
  README says so); the unchanged `answer` scenario still passes (`live/hold-haiku/answer-run.log`).

## Closed by design

- A killed (not exited) parent leaves two traces that this extension does not remove: a background child exits 1 when Pi's
  print mode writes its final output into the dead parent's pipe (`dist/core/output-guard.js` exits 1 on EPIPE; Pi takes
  stdout over at startup with a bound copy of the original write, so a child-side guard cannot intercept it, and the pipes
  carry the child's result summary and failure details, so moving them to files is not worth an exit code nobody reads once
  the parent is dead), and an interactive child's pane stays open after its Pi exited (only a live parent closes a child's
  pane). The recorded outcome is unaffected in both cases; README "Waiting for the answer" says so.
