# Ticket 14 live runs (pi -p)

Script: `npm run test:e2e-live-wait-answer` (`scripts/test-e2e-live-wait-answer.mjs`), every other `PI_SUBAGENT_*` variable unset. The script is the parent: it accepts the question in the parent inbox and, in "reply", writes the reply letter into the child's inbox 4 s after the child's session records its `subagent_wait_answer` call. The child is a real `pi -p` run of this checkout's child extension with the named model.

| Model | reply | deadline (20 s) | sigterm | off (`PI_SUBAGENT_DISABLE_MESSAGING=1`) | Output |
| --- | --- | --- | --- | --- | --- |
| zai/glm-5.3:max | pass (rerun) | pass | pass, exit 143 after 27 ms | pass | `live-pi-p-glm.txt`, `live-pi-p-glm-reply-rerun.txt` |
| anthropic/claude-opus-5-5:high | pass | pass | pass | pass | `live-pi-p-opus.txt` |

What the child sessions show (timelines are in the output files):

- reply: `subagent_message` (question) -> "Accepted by parent (idle) ... call subagent_wait_answer ..." -> `subagent_wait_answer` -> "The answer to your question m-... arrived" -> the reply envelope (`reply to m-...`) -> final report naming the code word; sidecar `done`, exit 0.
- deadline: the wait returns "No answer came by the reply deadline ..." with `terminate`; sidecar `ping` with the question; exit 0 (never a signal or a timeout).
- sigterm: SIGTERM during the wait; exit 143 within about 30 ms; sidecar `done` (no "needs input").
- off: no `subagent_message`, no wait tool; the child reports that it needs the code word; sidecar `done`.

Two runs of the first GLM attempt are kept in history only as findings, not as passes:

1. The first harness sent the reply 4 s after accepting the question. GLM (max thinking) took longer than that to call the wait, so the answer arrived first and the wait call was refused ("no open question ... already arrived"); its check matched the word "arrived" in the refusal. The harness now replies only after the wait call is recorded, and the check matches the answer result exactly.
2. "the final report ends with the code word" failed on a trailing period; the check now asks that the report names the code word (rerun passed).

Not run: the Herdr TUI script `test:live-herdr-wait-answer` (interactive auto-exit child staying open, Escape during the wait) was not written in this ticket; see the report.
