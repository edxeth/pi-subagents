# Ticket 15 live outcomes: a `pi -p` parent talks with its background children

Script: `scripts/test-e2e-live-background-parent.mjs` (`npm run test:e2e-live-background-parent`), run 2026-10-27 on branch
`comms/15-background-parents-talk-live` (tree after commit 06a5aee99 plus the script), with every inherited `PI_SUBAGENT_*`
variable unset:

```bash
env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') PI_SUBAGENT_LIVE_MODEL=<ref> \
  PI_SUBAGENT_LIVE_EVIDENCE_DIR=.scratch/subagent-comms/validation/15/live/<glm|opus> \
  node scripts/test-e2e-live-background-parent.mjs
```

Scenario: a `pi -p` parent on the live model launches `bp-asker` (asks its parent for a code word with
`subagent_message` kind `question`, then `subagent_wait_answer`) and `bp-noter` (sends a checkpoint note, holds in the fixture's
`hold_step`) in one batch. Mode `on` is the durable turn; mode `off` sets `PI_SUBAGENT_DISABLE_DURABLE_TURN=1` (the old sync
wait). The harness releases the noter in `on` once the parent has called `subagent_status` and holds the asker's steered report,
in `off` once the asker's first run has ended. All verdicts are read from the parent and child session JSONL and the fixture logs.

| Model | Mode | Outcome | Checks | Pairs (asker / noter) |
| --- | --- | --- | --- | --- |
| `zai/glm-5.3:max` | on | pass | 17/17 | clean_yield / clean_yield |
| `zai/glm-5.3:max` | off | pass | 13/13 | clean_yield / clean_yield |
| `anthropic/claude-opus-5-5:high` | on | pass | 17/17 | clean_yield / clean_yield |
| `anthropic/claude-opus-5-5:high` | off | pass | 13/13 | clean_yield / clean_yield |

Per-run output: `live/glm/output.txt`, `live/opus/output.txt`. Per mode: `live/<model>/background-parent-<mode>/summary.json`,
`sessions/` (parent, asker, noter JSONL), `markers/` (fixture logs).

## Session facts, durable turn on

Both models, parent session in this order:

1. `subagent` tool result: both children "launched async" (the launch did not wait).
2. `custom_message subagent_message`, `details.kind: "question"`, from `code-asker` (glm `m-3d16ada6`, opus `m-e45bfa71`).
3. The parent called `subagent_message` (`reply_to` the question) and `subagent_status` in one step. The answer's receipt:
   "Accepted by code-asker (running subagent_wait_answer for 8s)" (glm), "... for 2s" (opus): the asker was in its wait.
   `subagent_status` listed "Running descendants (2)" (glm at 17:57:44 UTC, opus at 17:59:56 UTC), before the noter's hold ended.
4. `custom_message subagent_message`, `kind: "note"`, from `note-holder`, with the checkpoint code.
5. The parent ended a turn ("waiting for both final reports"); the run stayed open.
6. `custom_message subagent_result` for `code-asker` (completed, carries the code word), a parent turn, then the
   `subagent_result` for `note-holder`: the order the children ended (fixture shutdown times). Then the final answer
   "PARENT DONE, <code>, <checkpoint>".
7. The process exited with 0, 130 ms (glm) after its last session entry.

Asker session (both models): `subagent_message` result "Accepted by parent (working) ... Your question is open"; then
`subagent_wait_answer` returned "The answer to your question m-… arrived"; then the parent's envelope (`relation: parent`,
`replyTo` the question); then "ASKER DONE <code>". One process. Noter session: note receipt "Accepted by parent (working)";
`hold_step` (inside codemode) held until the release (24.4 s glm, 2.8 s opus); "NOTER DONE".

Model behavior, not a product issue: glm's first answer call failed Pi's schema validation (malformed `kind`); the model
retried in its next step after the noter's note arrived, and the retry was accepted while the asker still waited.

## Session facts, durable turn off (`PI_SUBAGENT_DISABLE_DURABLE_TURN=1`)

Both models: the `subagent` tool result waited for both children: "Sub-agent \"code-asker\" requested help and exited ..."
with the question, plus the noter's completion; no steered `subagent_result`. The asker's `subagent_message` result:
"Your parent cannot answer while you run (your parent waits for your result ...). Your question is recorded as the outcome
of this run, \"needs input\"" (ask and end); it never called `subagent_wait_answer`. The noter's note receipt: "Accepted by
parent (waiting for your result; your parent reads this after you finish)"; the envelope reached the parent after the wait.
The parent called `subagent_status` after the wait ("No running descendants"), then `subagent_resume` with the code word in
the task; the resumed asker (second process) reported it; the parent's final answer named both codes; exit 0.

## Classification (scripts/AGENTS.md)

Every pair is `clean_yield`: the parent called only coordination tools (`subagent`, `subagent_message`, `subagent_status`,
`subagent_resume`), and each child called only its scenario's tools (`subagent_message`, `subagent_wait_answer`, `hold_step`;
codemode counts as the tools it ran).

## Round 1 (review repairs), zai/glm-5.3:max

The repairs are in commit 67757c7f5. The run output is in `round1-live-glm.txt`. The evidence is in `live/round1-glm/background-parent-{on,nested}/`.

| Mode | Outcome | Checks | Pairs |
| --- | --- | --- | --- |
| on | pass | 17/17 | asker clean_yield, noter clean_yield |
| nested | pass (attempt 2) | 10/10 | coordinator clean_yield, noter clean_yield |

Nested (new mode). The top-level `pi -p` parent launches `bp-coordinator`. That agent is a background child with `spawning: bp-noter`, so it is itself a `pi -p` parent with the durable turn. The coordinator launches `bp-noter`. The noter sends a note and then holds. The session facts:

1. The coordinator's session holds the noter's note envelope, then the assistant text "NOTE SEEN".
2. After that text, `<coordinator session>.durable-wait` exists, and the coordinator process (pid 4010040) still runs 12 s later. That is many top-level watcher polls past the 1 s terminal-summary grace. The fixture logged no shutdown, so the caller did not reap the coordinator.
3. After the release, the coordinator gets the `subagent_result` "Sub-agent \"note-holder\" completed (28s)" as a steer and replies "COORDINATOR DONE CHECK-2FFAAA".
4. The top level gets "Sub-agent \"note-coordinator\" completed (47s)" with the checkpoint and replies "TOP DONE CHECK-2FFAAA". It exits with 0.
5. No marker is left after the run, and the coordinator ran as one process.

Attempt 1 of the nested mode failed because of a script bug: the script did not write the coordinator agent file. The top level's model refused to launch an unlisted agent. Mode on passed in attempt 1.

The nested scenario was not rerun live against the tree before the repairs. Its red proof is the process test `durable-turn-process.test.ts` "is not reaped by its caller's watcher ..." under mutation M3 (`round1-red-process-reaper.txt`).
