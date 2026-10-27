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

## Herdr TUI runs (part 2)

Script: `npm run test:live-herdr-wait-answer` (`scripts/test-live-herdr-wait-answer.mjs`), run from a Herdr pane (`HERDR_ENV=1`) with `PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1`, `PI_SUBAGENT_LIVE_EVIDENCE_DIR=<this folder>/herdr-<family>` and the model, every other `PI_SUBAGENT_*` variable unset (`env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') ...`). The parent is a TUI Pi in a Herdr tab with its prompt submitted after startup, so its launch is async and it is idle when the child asks. The child is an interactive auto-exit agent in its own tab. It holds in `hold_step` until the parent's launch run has settled, then asks and ends its turn. The parent calls `parent_hold` (a fixture tool that the harness releases) before it answers, so the harness can watch the child wait.

| Model | answer | takeover | deadline (20 s) | off (`PI_SUBAGENT_DISABLE_MESSAGING=1`) | Output |
| --- | --- | --- | --- | --- | --- |
| zai/glm-5.3:max | pass, 15/15 (111 s) | pass, 17/17 (85 s) | pass, 8/8 (78 s) | pass, 6/6 (56 s) | `herdr-zai.txt`, `herdr-zai/` |
| anthropic/claude-opus-5-5:high | pass, 15/15 (33 s) | pass, 17/17 (52 s) | pass, 8/8 (38 s) | pass, 6/6 (23 s) | `herdr-anthropic.txt`, `herdr-anthropic/` |

What the sessions and the pane list show (both models, from `herdr-<family>/herdr-<scenario>/summary.json`, `sessions/` and `markers/`):

- answer: the child's `subagent_message` result is "Accepted by parent (idle; this request starts a turn) ... When you cannot go on without the answer, end your turn: this session stays open until the answer arrives ...". The parent session holds one envelope for the question (`kind: "question"`, `relation: "child"`), and the parent's event log has exactly one `agent_start` between the question call and the harness's release of `parent_hold` (one wake). The child then ends its turn with "WAITING FOR THE CODE WORD.". For 8 s (sampled every second) its tab stays in the Herdr tab list, its footer shows "Waiting for your parent's answer to m-… until HH:MM:SS; Escape stops waiting", `<child session>.exit` does not exist, the child fixture logs no shutdown and no run, the child made no `subagent_done` call, and the parent has no result. After the release, the parent's reply (`reply_to` the question id, `kind` note) gets "Accepted by wait-ans (idle; this request starts a turn)". The child session holds one envelope with that `replyTo` (relation parent), its model saw it, and a child run starts. The child's last line is "CODE WORD: PLOVER-<pid>", its tab closes by itself, and the parent holds one `subagent_result` with status `completed` and no `subagent_ping`. The parent's inbox ends empty.
- takeover: the same start. The harness presses Escape (`herdr pane send-keys <pane> esc`) in the child's pane during the wait. The footer then shows "Auto-exit disabled — close manually or /auto-exit to re-enable" in place of the wait status. For 15 s there is no sidecar, no shutdown, no run and no parent result (the deadline no longer applies). The harness types `/auto-exit`; the pane prints "Auto-exit re-enabled — will close after next response." and the takeover status leaves the footer. The harness then types an operator prompt. The child answers it ("No, my parent hasn't answered yet ..."), and at that normal end, with the question open and the 600 s deadline ahead, it waits again: the footer shows the wait, with no sidecar and no outcome for 8 s. This is the README rule ("`/auto-exit` re-arms the normal-end rules: at the next normal end, the child waits again while the deadline has not passed") and the ADR 0006 takeover row ("`/auto-exit` re-arms both, and the normal-end rows apply again"). After the release, the reply wakes the child ("idle; this request starts a turn"), and the child completes with "CODE WORD: DUNLIN-<pid>". Its tab closes; the result is `completed` with no `subagent_ping`.
- deadline: the agent file has `reply-deadline: 20`; the parent's prompt says not to answer. The child waits with its pane open and no sidecar. The parent sends no `subagent_message`. The child fixture logs its shutdown 20059 ms (zai) and 20060 ms (Opus) after the question call. The parent holds exactly one `subagent_ping` whose `details.message` is "What is the code word?\n\nLast report before the run ended:\nWAITING FOR THE CODE WORD.", with content "Sub-agent \"wait-ddl\" needs help (…)", and no `subagent_result` (no completed, failed or timed-out result). The child's tab closes.
- off: the child runs with messaging off and has no `subagent_message` tool. It reports "CODE WORD: UNKNOWN", its tab closes, and the result is `completed` with no `subagent_ping`.

Pairs: `clean_yield` everywhere (the harness tool `parent_hold` is not counted as the parent's work), except zai `off`, which is `auxiliary` because the child called `codemode` while it looked for the absent tool.

Earlier zai runs, kept as findings, not passes:

1. `herdr-zai-first-run.txt`: takeover failed on a harness check. The check for "the takeover status is gone" read the whole visible screen, and the conversation still showed the "Warning: Auto-exit disabled ..." notification after `/auto-exit` had cleared the status. The harness now reads the footer only (the lines below the last rule). answer, deadline and off passed.
2. `herdr-zai-second-run.txt`: answer and deadline failed on a race. The child asked while the parent's launch run was still ending, so the receipt was "Accepted by parent (working)" and no wake happened. The harness now holds the child in `hold_step` until the parent's launch run has settled. In the same answer run, GLM also mistyped the `reply_to` (m-b8b78864 for m-b8b77864). The reply was then not an answer: it was shown without a turn ("idle; it reads this at its next turn"), and the child kept waiting toward its 600 s deadline. That is model behavior, not a feature defect: the receiver treats a `reply_to` that names no open question as an ordinary letter.

No feature defect was found in these runs.

## Herdr TUI runs, review round 2 (reload)

Same script and command as part 2, on tree `2ec047bf9` plus the harness change below, `HERDR_ENV=1`, `PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1`, `PI_SUBAGENT_LIVE_EVIDENCE_DIR=<this folder>/round2-herdr-<family>`, every other `PI_SUBAGENT_*` variable unset. Two scenarios are new:

- reload-answer: the answer start; while the child waits, the harness types `/reload` in its pane. The parent's answer comes after the reload.
- reload-window: the parent's answer is written into the child's inbox inside the reload, between the old runtime's shutdown and the new runtime's start (the review's round-1 P2 boundary).

| Model | answer | takeover | deadline (20 s) | reload-answer | reload-window | off | Output |
| --- | --- | --- | --- | --- | --- | --- | --- |
| zai/glm-5.3:max | pass, 15/15 (53 s) | pass, 17/17 (61 s) | pass, 8/8 (48 s) | pass, 16/16 (45 s) | pass, 10/10 (46 s) | pass, 6/6 (38 s) | `round2-herdr-zai.txt`, `round2-herdr-zai/` |
| anthropic/claude-opus-5-5:high | provider error in the full run; rerun pass, 15/15 (37 s) | pass, 17/17 (62 s) | pass, 8/8 (40 s) | pass, 16/16 (33 s) | pass, 10/10 (26 s) | pass, 6/6 (21 s) | `round2-herdr-anthropic.txt`, `round2-herdr-anthropic/`; rerun `round2-herdr-anthropic-answer-rerun.txt`, `round2-herdr-anthropic-answer-rerun/` |

Pairs: `clean_yield` in every scenario for both models.

The Opus `answer` failure in the full run is a provider error, not a feature defect: the parent's assistant message that called `subagent_message` (the reply) ended with `stopReason: "error"` and "api_error ... read: connection reset by peer" (`round2-herdr-anthropic/herdr-answer/sessions/parent--*.jsonl`). No reply was sent, so the harness timed out waiting for its receipt. Before that, the question, the wake and the wait checks passed (3/3). The scenario passed alone right after.

The three open points of the reload scenarios:

1. `/reload` needs one Enter. The harness types the text, waits 500 ms and presses Enter; it presses Enter again only when no reload shutdown follows within 4 s. All four reload runs record "Enter presses /reload took: 1".
2. The reload shows in the child's fixture log: one `shutdown` event with `reason: "reload"`, the session marker rewritten by the new runtime with `reason: "reload"`, and one process (one marker pid). No other shutdown comes before the child completes.
3. The letter lands inside the reload window, but only because the harness now holds the window open. Without the hold, it was not proven:
   - `round2-explore-zai.txt` (the harness of `2ec047bf9`): the letter was written 15 ms after the reload shutdown, and the new session marker did not exist yet (`restartedBeforePublish: false`). That proves nothing: Pi loads the `-e` child extension (with the inbox receiver) before the config root's `extensions/` folder (the fixture) (`mergePaths(cliEnabledExtensions, enabledExtensions)` in Pi's `resource-loader.js`), so the receiver's `session_start` runs before the fixture writes its marker.
   - `round2-explore2-zai.txt`: a first hold in the fixture's `session_start` failed its own window check. The receiver had already started, claimed the letter 9 ms after it was written and woke the child, all while the fixture's start was still held. The same evidence shows the load order.
   - The fixture now holds in its `session_shutdown` handler for reason `reload`, on request (`holdReload` in `scripts/live-comms-matrix-common.mjs`). Pi awaits each handler in load order, so during the hold the old receiver has stopped (its shutdown handler ran first) and the new runtime does not exist yet. The harness writes the answer during the hold and waits 2.5 s (more than the receiver's 1 s inbox poll). It then checks that the letter is still pending, unclaimed and without a receipt, and releases the hold. Both models: `pendingInWindow: true`, `receiptInWindow: false`, hold end `released`.
   - Red against the old receiver: `round2-herdr-red-zai.txt` ran reload-window with `src/runtime/message-receiver.ts` and `src/session/inbox.ts` restored from `7547ce7d7` (before `58676889b`), then put back. The answer was recorded in the child session 283 ms after the release (`replyTo` the question), but no `agent_start` followed. The child stayed idle with no wait until the harness closed it 240 s later; the parent got no result. This is the reviewer's round-1 diagnostic, now seen live. The green runs above pass on the same harness.

What the reload sessions show (both models, from `round2-herdr-<family>/herdr-reload-*/summary.json`, `markers/` and `sessions/`):

- reload-answer: after the reload the footer again shows "Waiting for your parent's answer to m-… until HH:MM:SS; Escape stops waiting". The time equals the question's `subagent_message` result time plus 600 s (zai 17:59:58, Opus 18:08:13), so the restored hold keeps the original deadline. For 8 s the pane stays open, with no sidecar, no run and no outcome. After the release, the parent's reply (`reply_to` the question) gets "Accepted by wait-rla (idle; this request starts a turn)". The child shows one envelope with that `replyTo`, and its model saw it. A child run starts (zai 13 s, Opus 12 s after the reload shutdown, so the wake comes after the restore). The child reports "CODE WORD: STILT-<pid>" and its tab closes. The parent holds one `subagent_result` `completed` and no `subagent_ping`. The parent's inbox ends empty.
- reload-window: the answer, written inside the held window, gets "idle; this request starts a turn". After the release, the new runtime's start drain finds the answer waiting. It shows the answer only after the hold was restored, as a wake: `agent_start` 1.3 s after the release, and the context envelope 3 ms later. The child reports "CODE WORD: AVOCET-<pid>" and its tab closes. The parent holds one `completed` result and no "needs input".
