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

## Left open

- Issue 16 (`.scratch/subagent-comms/issues/16-wait-after-closing-cutoff.md`): a wait after the closing cutoff runs with no
  inbox reader until its deadline (pre-existing, found in the design review).
- The duplicate check fingerprints body and `reply_to`, not kind: a note re-sent unchanged as a request within 10 s is dropped
  with an explicit receipt. Unchanged.
