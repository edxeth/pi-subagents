# Final live matrix on the complete feat/comms tree (2026-10-27)

Branch `comms/final-matrix` in `~/pi-subagents-comms/final-matrix`, based on feat/comms f757ac73e (all 15 tickets merged). The harness fixes are three commits on this branch (see "Harness problems fixed"). No feature code changed.

## How the runs were made

- `run-live.sh <out-dir> <model-ref> <npm-script> [args...]` runs one script. It unsets every inherited `PI_SUBAGENT_*` variable and sets `PI_SUBAGENT_LIVE_MODEL`, `PI_SUBAGENT_LIVE_EVIDENCE_DIR=<out-dir>/evidence` and `PI_SUBAGENT_KEEP_E2E_TMP=1`. Each run gets its own `TMPDIR=/home/devkit/tmp-verify/final-matrix-XXXXXX`, so its temp roots and no-session inboxes are its own. After the run, the script copies the session and fixture JSONL of the kept temp root to `<out-dir>/sessions/` (copies that `evidence/` already holds were removed afterwards). It lists the `.inbox` folders that are left in `inboxes-at-end.txt`, and then deletes the temp root, because the root holds a copy of auth.json. For the Herdr group, `EXTRA_ENV=PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1` is set.
- `run-herdr-chain.sh` ran the Herdr group one script at a time, glm then opus. `run-scripts-chain.sh <ref> <family>` ran group 2 for one model. `run-sync-reruns.sh` reran the scripts that fixes 2 and 3 touched. Group 1 ran the three models in parallel. Group 2 ran glm and opus in parallel with the Herdr chain.
- Layout: `<group>/<model>/<script>/` holds `run.txt` (the console output, ending with `exit <code> seconds <n>`), `evidence/` (per scenario: `summary.json`, `sessions/`, `markers/`, when the script supports the evidence dir), `sessions/` and `inboxes-at-end.txt`. A rerun after a fix sits in a subfolder (`rerun-durable/`, `rerun-sync/`, `rerun/`). The groups are `pi-matrix`, `pi-scripts` and `herdr`. The models are `zai-glm` = zai/glm-5.3:max, `anthropic-claude` = anthropic/claude-opus-5-5:high and `openai-gpt` = openai/gpt-6.1-sol:high.
- `collect.py` prints one line per run and per scenario: the check counts, the pair classifications, the recorded (not asserted) values and the failed checks. Its output is in `collected.txt`. `logs/` holds the console output of the chains.
- Never run: `npm test`, `npm run verify`, coverage (the loop rules).

## Group 1: `pi -p` matrix (`test:e2e-live-comms-matrix`, scenarios a to g)

Cells: outcome, asserted checks passed/total, scenario time. "run 1" is the first full run on f757ac73e. "after fix 1" is the rerun of `nested standalone` (all modes) with harness fix 1 (254d56411); the mode `sync` exists only after that fix. Each full run 1 took 442 s (glm), 287 s (opus) and 337 s (gpt) in total. The reruns took 334 s, 177 s and 263 s.

| Scenario | Mode | zai/glm-5.3:max | anthropic/claude-opus-5-5:high | openai/gpt-6.1-sol:high |
| --- | --- | --- | --- | --- |
| (a) nested | on | run 1: fail 14/16, 82 s; after fix 1: pass 16/16, 82 s | run 1: fail 14/16, 41 s; after fix 1: pass 16/16, 45 s | run 1: fail 14/16, 57 s; after fix 1: pass 16/16, 55 s |
| (a) nested | off | run 1: pass 13/13, 75 s; after fix 1: pass 13/13, 70 s | run 1: pass 13/13, 35 s; after fix 1: pass 13/13, 31 s | run 1: pass 13/13, 43 s; after fix 1: pass 13/13, 46 s |
| (a) nested | sync | pass 16/16, 47 s | pass 16/16, 29 s | pass 16/16, 44 s |
| (b) mixed | on | pass 10/10, 32 s | pass 10/10, 17 s | pass 10/10, 21 s |
| (b) mixed | off | pass 8/8, 28 s | pass 8/8, 18 s | pass 8/8, 21 s |
| (c) standalone | on | run 1: fail 21/23, 35 s; after fix 1: pass 23/23, 42 s | run 1: fail 21/23, 23 s; after fix 1: pass 23/23, 23 s | run 1: fail 21/23, 29 s; after fix 1: pass 23/23, 30 s |
| (c) standalone | off | run 1: pass 19/19, 49 s; after fix 1: pass 19/19, 39 s | run 1: pass 19/19, 23 s; after fix 1: pass 19/19, 24 s | run 1: pass 19/19, 33 s; after fix 1: pass 19/19, 57 s |
| (c) standalone | sync | pass 23/23, 50 s | pass 23/23, 21 s | pass 23/23, 29 s |
| (d) verifier | on | pass 17/17, 20 s | pass 17/17, 9 s | pass 17/17, 12 s |
| (e) rules | on | pass 10/10, 31 s | pass 10/10, 22 s | pass 10/10, 31 s |
| (f) budgets | on | pass 9/9, 16 s | pass 9/9, 5 s | pass 9/9, 7 s |
| (f) budgets | off | pass 6/6, 36 s | pass 6/6, 27 s | pass 6/6, 25 s |
| (g) observe | on | pass 10/10, 18 s | pass 10/10, 6 s | pass 10/10, 9 s |
| (g) observe | off | pass 4/4, 12 s | pass 4/4, 7 s | pass 4/4, 7 s |

The 6 failures of run 1 (2 per model) were all stale harness expectations. Fix 1 explains them.

Session facts (one line per scenario, from the session JSONL and the summaries):

- (a) nested on: the coordinator launched alpha and beta async ("launched async ... delivered automatically as a steer message"). Alpha's receipt was "Accepted by parent (working)" and the top level's was "Accepted by coord-hub (working)". Both envelopes were recorded as steers after the launch and before alpha's `subagent_result` (opus: launch #9, alpha #12, top #14, result #16). The coordinator's inbox was empty at the end.
- (a) nested sync (`PI_SUBAGENT_DISABLE_DURABLE_TURN=1`): alpha's receipt was "Accepted by parent (waiting for your result; your parent reads this after you finish)" and the top level's was "Accepted by coord-hub (running subagent for 7-11s)". Both envelopes came right after the launch tool result (#9, then #10 and #11).
- (a) nested off: alpha had no `subagent_message`. The top level's note was `queued` and stayed pending in the coordinator's inbox. The coordinator recorded no envelope.
- (b) mixed on: the async child's receipt named its open tool ("running codemode for 2s"), it recorded the envelope (relation parent), and its final line had the code word (recorded) for all three models.
- (c) standalone on: both children's notes to the top level got "Accepted by parent (working)". The top level recorded each envelope after the launch and before that child's result. The no-session child's temporary session path and inbox were gone after the run.
- (c) standalone off: the notes waited pending and unclaimed while each child ran. The standalone child's note was still pending after it exited. The no-session child's inbox was gone.
- (d) verifier: each attempt dropped the letter that was written straight into its inbox ("verifier attempts receive no messages") and kept no copy. The parent's `subagent_message` refused the run, and `subagent_status` did not list it.
- (e) rules: `message-to: children` refused the parent ("your message-to rule (children) does not allow parent"). `message-from: parent` recorded the note. `message-from: children` dropped it and kept no letter.
- (f) budgets on: note 9 was dropped with the pair-budget receipt and was not recorded. The task budget record lists 8 accepted notes (2160 bytes, 0 wakes).
- (g) observe on: roster, status, steps and a transcript export that records the `hold_step` call. Off: no observation tool.

## Group 2: other `pi -p` live scripts

Cells: outcome, checks passed/total, run time. "assert-style" scripts stop at the first failed assertion and print a JSON summary, so they give no check count. Their pass means that every assertion held and the exit code was 0.

| Script | Modes | zai/glm-5.3:max | anthropic/claude-opus-5-5:high |
| --- | --- | --- | --- |
| parent-message | on, cutoff, off | pass 36/36 (13 + 14 + 9), 119 s | pass 36/36, 55 s |
| child-message | harness-on, harness-off, sync-on, sync-off | run 1: fail 32/33 (sync-on 10/11), 127 s. After fix 2, sync-on + sync-off: pass 17/17, 87 s | run 1: fail 32/33 (sync-on 10/11), 54 s. After fix 2: pass 17/17, 55 s |
| observe-child | on, off | pass (assert-style), 29 s | pass (assert-style), 16 s |
| transcript-export | on, off | pass (assert-style), 91 s | pass (assert-style), 60 s |
| question | on, off | run 1: fail 13/21 (on 7/14, off 6/7), 226 s. After fix 3: pass 21/21, 87 s | run 1: fail 13/21, 46 s. After fix 3: pass 21/21, 64 s |
| wait-answer | reply, deadline, sigterm, off | pass 19/19, 87 s | pass 19/19, 56 s |
| tree-message | grandchild and siblings, on and off | pass 22/22, 20/20, 15/15, 14/14; 241 s | pass 22/22, 20/20, 15/15, 14/14; 118 s |
| observe-descendant | on, off | pass 15/15, 9/9; 118 s | pass 15/15, 9/9; 50 s |
| background-parent | on, off, nested | pass 17/17, 13/13, 9/9; 202 s | pass 17/17, 13/13, 9/9; 96 s |
| stuck-alert | on, off | pass (assert-style), 102 s | pass (assert-style), 35 s |

Session facts:

- parent-message: on: "Accepted by probe (running slow_step for 2s)", and the envelope landed after the `slow_step` result and before the final answer. Cutoff: the settle-time note got "finishing; it reads this before its run ends", and a late note stayed queued after the cutoff. Off: the letter stayed unclaimed. Every child exited within 122 ms of `session_shutdown`.
- child-message: harness-on: the child's note waited in the harness-owned inbox with receipt `queued`. Sync-on (after fix 2): the receipt said the parent waits for its result, and the parent recorded the envelope after the `subagent` tool result. Off: no tool, no letter.
- question (after fix 3): on: the parent in a sync wait declined the question unshown. The child ended as "needs input" (ping sidecar with the question). The parent resumed it once with the answer, and the resumed run ended `done` with the code word. The parent's inbox kept no letter. Off: the child had no tool and ended with an ordinary report.
- wait-answer: reply: the wait returned with the answer, and the sidecar was `done`. Deadline: the wait ended at the reply deadline, and the sidecar was a ping with the question. SIGTERM during the wait: exit within 29 ms (code 143), with no needs-input after the stop. Off: no question was asked.
- tree-message: grandchild on: grand-open recorded the top level's letter (relation `other`), and a letter to grand-closed was dropped at intake by its `message-from` rule. Siblings on: sib-sender's note was accepted by sib-holder ("running codemode for 4s"; relation `sibling`, charged once to the sideways budget). The control sender's own `message-to` refused its sibling and spent no budget, and ctl-holder got no letter. Off: no member had `subagent_message` or `PI_SUBAGENT_TREE_DIR`, and a raw letter stayed queued.
- observe-descendant: on: the top level's roster listed the coordinator, then the grandchild with its tree path. It read the grandchild's status and steps (the open `hold_step` included) by tree path, and the status said that only the grandchild's parent gets alerts. Observing itself or a parent was refused. Off: no member had `subagent_status`, and the grandchild wrote no state file.
- background-parent on: the launch returned at once (async). The asker's question was open on the live path ("Accepted by parent (working) ... Your question is open"). The parent answered with `subagent_message` ("running subagent_wait_answer for 6s"), and the answer came before the asker's report. The parent called `subagent_status` while the noter held. Both reports arrived as steered results in the order the children ended. Off (`PI_SUBAGENT_DISABLE_DURABLE_TURN=1`): the launch waited in its tool call. The question was not sent as a message (ask and end). The parent resumed the asker, so the asker ran twice. Nested: the coordinator answered the noter's note while the noter held. The coordinator still ran 12 s after its answer (not reaped) and got the noter's report as a steered result. No durable-wait marker was left at the end.
- observe-child: on: status "running tools ... long_command" with the command and its age. Off: "state unknown (no state file yet ...)".
- transcript-export: the export header (`kind: export`, version 1) had 6 records, a 4 KiB tool-result cap and no thinking blocks. The parent diagnosed the failing `inventory_lookup` call (HTTP 503) from the export.
- stuck-alert: 6 `flaky_probe` failures in a row raised a same-failure streak (on). Off: no state file and no alert.

## Group 3: Herdr (TUI parents, one script at a time)

| Script | Scenario | zai/glm-5.3:max | anthropic/claude-opus-5-5:high |
| --- | --- | --- | --- |
| comms-matrix (255 s / 127 s) | reload | pass 7/7 | pass 7/7 |
| | escape | pass 11/11 | pass 11/11 |
| | crash | pass 8/8 | pass 8/8 |
| | observe-wake | pass 4/4 | pass 4/4 |
| question (155 s / 60 s) | live-background | pass 13/13 | pass 13/13 |
| | live-interactive | pass 14/14 | pass 14/14 |
| | off-background | pass 6/6 | pass 6/6 |
| wait-answer (330 s / 216 s) | answer | pass 15/15, 57 s | pass 15/15, 31 s |
| | takeover | pass 17/17, 81 s | pass 17/17, 61 s |
| | deadline | pass 8/8, 51 s | pass 8/8, 39 s |
| | reload-answer | pass 16/16, 55 s | pass 16/16, 34 s |
| | reload-window | pass 10/10, 38 s | pass 10/10, 29 s |
| | off | pass 6/6, 49 s | pass 6/6, 21 s |
| stuck-alert | default | pass (assert-style), 73 s | pass (assert-style), 36 s |
| escape-result | default | pass (assert-style), 62 s | pass (assert-style), 41 s |
| parent-message | background-note, interactive-wake | pass 6/6, 9/9; 176 s | pass 6/6, 9/9; 162 s |
| child-message | default | run 1: fail 0/1 (the parent Pi did not start within 30 s), 32 s. Rerun alone: pass 12/12, 80 s | pass 12/12, 51 s |
| observe-child | default | pass (assert-style), 34 s | pass (assert-style), 23 s |
| transcript-export | default | pass (assert-style), 68 s | pass (assert-style), 39 s |

Session facts:

- reload (h): after `/reload`, the request got "idle; this request starts a turn" and had exactly one envelope. One parent run followed the reload, and no letter was left in the parent's inbox.
- escape (i): the first request waited behind `parent_hold` and was recorded once after Escape, before the next human prompt. The second request got "recorded without a turn because the session was stopped". The third request woke the parent.
- crash (k): the note stayed claimed and unrecorded after SIGKILL, and the parent got a failed result. The resumed child recorded the note exactly once. The resumed child made 0 `hold_step` calls (recorded).
- observe-wake (j): `subagent_status` showed the interactive child idle. The request got "idle; this request starts a turn" and started a run in the child.
- question: the live answers were accepted while the child was busy ("running codemode for 0-4s", or "working"). With messaging off, the background child could not ask.
- wait-answer: the parents' replies got "Accepted by <child> (idle; this request starts a turn)". `/reload` took one Enter press in reload-answer and in reload-window, for both models (recorded).
- stuck-alert: the alert was `same-failure`, `flaky_probe {"target":"db"}`, count 4, alert 1 of 8 per task, after 6 child failures. After the alert, the opus parent called `subagent_message`, and the glm parent called `subagent_status`, then `subagent_message` (a request to stop probing).
- escape-result: exactly one report entry after the stopped run, no new run, and the model quoted the report at the next prompt.
- parent-message: background-note: "Accepted by msg-note-… (running slow_step for 4s)", and the child's final report followed the note. Interactive-wake: the note to the idle child got "idle; it reads this at its next turn" and started no run in the quiet window. The request got "idle; this request starts a turn", started a run, and the child read the earlier note in that turn.
- child-message: the child's note to the idle TUI parent got "idle; it reads this at its next turn" and started no parent run. Its request got "idle; this request starts a turn" and started one, while the child still waited in its third gate. The parent recorded the child's report after the gates.

## Pair classifications (scripts/AGENTS.md)

No `duplicate` anywhere: no parent called a child's work tool (`hold_step`, `slow_step`, `long_command`, `inventory_lookup`, `flaky_probe`, `gate_step`).

`auxiliary` (the child used a tool outside its scenario):

- pi-matrix: nested-off alpha, all three models in run 1 and in the rerun (codemode calls that looked for the absent `subagent_message`). glm nested-on beta in the rerun (`read`). glm observe-on (`bash`). gpt standalone-off, both children, in run 1 and in the rerun (codemode). glm standalone-off in run 1, the standalone child (`mcp__chrome_devtools__list_console_messages` and codemode).
- pi-scripts: opus tree-message siblings-off sib-sender. glm tree-message grandchild-off grand-open. child-message sync-off children (codemode searches, 2 calls for opus and 2-4 for glm).
- herdr: question off-background (opus: codemode; glm: codemode x3). glm wait-answer off (codemode). glm stuck-alert: the child answered the parent's request with its own `subagent_message` (unrequested by its task).

Every other pair is `clean_yield`. The scripts that print no classification (parent-message, child-message harness modes, question, wait-answer, observe-child, transcript-export, stuck-alert, the Herdr assert-style scripts) were classified from the per-session tool calls.

## Harness problems fixed (one commit each)

1. 254d56411 `test(live): comms matrix expects the durable turn of a pi -p parent`. Since ticket 15, a `pi -p` parent launches async and holds its run in the durable turn. A child's letter is then shown as a steer at once, and its receipt names the parent's busy state, `working` (README "What the tool returns"; ADR 0006, print-mode durable-turn row). Scenarios (a) and (c) still expected the pre-ticket-15 sync wait ("waiting for your result", "running subagent for Ns"). The on mode now asserts the durable-turn contract: busy receipts, an async launch with a `subagent_result` message, and envelopes after the launch and before that child's result. The new `sync` mode keeps the old assertions with `PI_SUBAGENT_DISABLE_DURABLE_TURN=1`. The check "received alpha's result as a tool result" in run 1 passed only because the async launch acknowledgment names alpha. It is now exact in both forms.
2. 8a31924b3 `test(live): child-message sync scenarios disable the durable turn`. Same cause: `sync-on` checks the sync-wait receipt. The parent now runs with `PI_SUBAGENT_DISABLE_DURABLE_TURN=1`. `test-e2e-live-background-parent.mjs` covers the durable path.
3. 7dbaa0ebb `test(live): question script parent disables the durable turn`. Same cause: the script checks the ask-and-end path of a parent in a sync wait. Before the fix, the question went live ("Your question is open"), so 7 checks of on and 1 of off failed. The live path is covered by background-parent and the Herdr question script.

Not fixed, recorded:

- `test-live-herdr-child-message.mjs` waits 30 s for the parent Pi to start (`waitForStartup`). In run 1 with glm, the machine load average was about 16 to 19 on 16 cores (the parallel groups and other work on the machine), and the parent did not start in time. Run alone, it passed (12/12). The error text shows the pane screen from the start of the wait, not from the timeout, because `getScreen` is evaluated before `waitFor` polls. This makes a startup failure hard to diagnose.
- These scripts were written before ticket 15 and still describe a `pi -p` parent as "sitting in its sync wait" in places that do not affect the checks: the (b) mixed header (a mixed batch is still a sync barrier, so this is correct) and `test-e2e-live-parent-message.mjs` line 6.

## Model-behavior observations (not defects)

- Harness-as-parent is visible to a live parent: under the durable turn, the top level's model reads its children's reports while it runs. In opus standalone-on (run 1), the top level wrote "neither result is right. Each one says I sent it a code word, and I sent no messages". The harness had sent those notes with the top level's identity. Scenarios that send in the parent's name should expect that a live parent model may doubt such notes. They assert no model text, so the checks are not affected.
- Models often call `hold_step` and `subagent_message` through codemode. The receipts then name `codemode` as the open tool, as ADR 0006 says.
- With messaging off, children of all three models often search for the absent `subagent_message` tool with codemode (nested-off alpha for every model, child-message sync-off, the Herdr off scenarios). One glm child called an MCP browser tool (`mcp__chrome_devtools__list_console_messages`): the temp config root copies the user's mcp.json, so children see the user's MCP tools.
- In question off (run 1 and the rerun), the glm parent called `subagent_resume` after the child reported that it could not ask. Opus resumed only in on mode.
- In the Herdr question and wait-answer runs, the parents answered with `reply_to` set. In wait-answer `answer`, glm sent its answer with `kind: "note"`. The answer was accepted and the scenario passed.
- Recorded "final line names the code word" values were true for every model in (a) and (b).

## Defects

None. See `DEFECTS.md`.

## Cleanup

`cleanup-check.txt`: after all runs, there were no `.inbox` folders in `/tmp/pi-subagents/sessions` or under `/home/devkit/tmp-verify`. No run TMPDIR, no temp root and no live process from these runs remained. No run listed a no-session inbox at its end. The temporary agents lived in the temp roots and were deleted with them. No Herdr tab from these runs remained (`herdr tab list`).
