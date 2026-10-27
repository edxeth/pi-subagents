# Ticket 08: live outcomes

Environment: every `PI_SUBAGENT_*` variable of the enclosing subagent unset (`env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') ...`), then `PI_SUBAGENT_LIVE_MODEL` set per run. Date 2026-10-27. Branch comms/08-questions-replace-caller-ping.

## (a) `npm run test:e2e-live-question` (`scripts/test-e2e-live-question.mjs`): a `pi -p` parent in a sync wait

| Model | on | off | Evidence |
| --- | --- | --- | --- |
| zai/glm-5.3:max | pass (30 s) | pass (50 s) | `live-e2e-question-glm.txt` (21/21 checks) |
| anthropic/claude-opus-5-5:high | pass (24 s) | pass (17 s) | `live-e2e-question-opus.txt` (21/21 checks) |

Session facts read from the parent and child session JSONL and the child's exit sidecar (logged by a fixture in the child's process `exit` handler, because the parent consumes the sidecar):

- on, both models: the child called `subagent_message({ to: "parent", kind: "question", message: "What is the code word?" })` once. Its tool result has `details.verdict: "needs-input"` and the text "Your parent cannot answer while you run (your parent waits for your result and reads nothing until you finish). Your question is recorded as the outcome of this run, \"needs input\" ...": the parent's receiver declined the question (awaited), so the child took the ask-and-end path. The first sidecar is `{"type":"ping","name":"asker-probe","message":"What is the code word?",...}`. The parent's `subagent` result reads `Sub-agent "asker-probe" requested help and exited. Resume it with subagent_resume using sessionFile ... Message from the subagent: What is the code word?`. The parent's inbox holds no letter (the declined letter was deleted unshown). The parent called `subagent_resume` once with the answer in the task; the resumed child's session records the answer as its user message, its final report ends with the code word, the second sidecar is `done`, and the resume result is a completion that names the code word. Parent's last line: `PARENT DONE, KESTREL-...`.
- off (`PI_SUBAGENT_DISABLE_MESSAGING=1`), both models: the child had no `subagent_message` tool and never called it; its run ended with its report ("I need the code word from my parent, but I couldn't ask ..."); the launch run's sidecar is `done` and no sidecar is a ping; the parent's result is `Sub-agent "asker-probe" completed`. GLM's parent then chose to resume the child with the code word anyway (its own reading of the report; recorded as info, outside the contract); Opus did not.
- First GLM attempts (kept only in this file's history): the launch name `asker` was refused by the name rule (`<scope>-<role>`), and the parent retried; the script now names the child `asker-probe` and reads the last `subagent` result. The off oracle "parent did not resume" was a model-compliance check, not a contract; it became an info line, and the check is now that no sidecar of the off scenario is a ping.

## (b) `test:live-herdr-question`: NOT DONE in this part

The Herdr scenarios (an idle TUI parent woken by a child's question and answering with `reply_to`; an interactive auto-exit child asking while the parent is idle) are not written yet. Handed off; see the part-3 report.
