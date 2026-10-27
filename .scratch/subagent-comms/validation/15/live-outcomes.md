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
