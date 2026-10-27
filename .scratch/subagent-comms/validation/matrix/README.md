# Tree-messaging validation matrix (2026-10-27)

Branch `comms/validation-matrix`, based on feat/comms 881b23340. Scripts:

- `scripts/test-e2e-live-comms-matrix.mjs` (`npm run test:e2e-live-comms-matrix -- [scenario[:on|off]...]`), `pi -p` based.
- `scripts/test-live-herdr-comms-matrix.mjs` (`npm run test:live-herdr-comms-matrix -- [reload] [escape] [observe-wake] [crash]`), Herdr based, needs `PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1`. Run in Herdr panes on branch `comms/final-fixes`; results in "Herdr scenarios" below.
- `scripts/live-comms-matrix-common.mjs`: the fixture extension (`hold_step`, launch facts, active tools, context envelopes by letter id, `subagent_message` results, tool calls including nested codemode calls, run events) and the session/evidence helpers.

Each scenario writes `<family>/<scenario>-<mode>/summary.json` (checks, receipts, classification, timelines), `sessions/` (parent and child session JSONL) and `markers/` (fixture logs). `<family>/run.log` is the console output, `<family>/matrix.json` the rows.
Verdicts use structured fields only: `details.letterId` of `subagent_message` custom messages, receipt verdicts and runtime receipt text, tool names, fixture events. Model text is recorded (`recorded` entries), never asserted.

## Matrix (pi -p)

Models: zai/glm-5.3:max, anthropic/claude-opus-5-5:high, openai/gpt-6.1-sol:high. "off" is `PI_SUBAGENT_DISABLE_MESSAGING=1` (for observe: `PI_SUBAGENT_DISABLE_OBSERVATION=1`).

| Scenario | Mode | zai/glm-5.3:max | anthropic/claude-opus-5-5:high | openai/gpt-6.1-sol:high |
| --- | --- | --- | --- | --- |
| (a) nested background coordinator | on | pass (86 s) | pass (30 s) | pass (50 s) |
| (a) nested background coordinator | off | pass (76 s) | pass (31 s) | pass (45 s) |
| (b) mixed sync + async batch (harness-as-parent note) | on | pass (34 s) | pass (17 s) | pass (20 s) |
| (b) mixed sync + async batch | off | pass (45 s) | pass (17 s) | pass (24 s) |
| (c) standalone + no-session children | on | pass (203 s). After D1: pass (65 s, 23/23), inbox gone (`standalone-rerun/zai-glm/`) | pass (26 s). After D1: pass (24 s, 23/23), inbox gone (`standalone-rerun/anthropic-claude/`) | pass (30 s). Not rerun after D1 |
| (c) standalone + no-session children | off | pass (89 s). After D1: pass (76 s, 19/19) | pass (23 s). After D1: pass (19 s, 19/19) | pass (32 s). Not rerun after D1 |
| (d) verifier exclusion | on | pass (29 s); recorded: letter "queued" (D2). After the D2 fix: pass (36 s), letter "dropped" (`d2-rerun/zai-glm/`) | pass (17 s); recorded: "queued". After the D2 fix: pass (9 s), "dropped" (`d2-rerun/anthropic-claude/`) | pass (13 s); recorded: "queued". Not rerun after the D2 fix |
| (e) message rules | on | pass (35 s) | pass (27 s) | pass (30 s) |
| (f) pair budget, 9 notes | on | pass (22 s) | pass (7 s) | pass (8 s) |
| (f) pair budget, 9 notes | off | pass (65 s) | pass (26 s) | pass (26 s) |
| (g) observation (status, steps, export) | on | pass (41 s) | pass (7 s) | pass (10 s) |
| (g) observation | off | pass (51 s) | pass (8 s) | pass (9 s) |

Off is not run for (d) (messaging off changes nothing about a verifier run) and (e) (no tool, nothing to refuse). 36/36 runs pass. After the last lint-only refactor of the script (and a fix so each verifier attempt's tool list is read from its own process), `verifier` and `observe:on` were run again for all three models: all pass (`final-script-rerun/<family>/`).

Harness-as-parent: a `pi -p` parent sits in its sync wait (every launch from a `pi -p` parent waits), so its model cannot call `subagent_message` mid-run. Parent notes in (a), (b), (c), (e) are written by the harness through `src/runtime/message-sender.ts` with the real parent's identity (the parent inbox the child recorded); (d), (f), (g) launch or drive the child in-process. Each summary.json names its pattern in `parentPattern`.

## Pair classification (scripts/AGENTS.md)

No `duplicate` anywhere. `auxiliary` (child used tools outside its scenario):

- zai-glm: budgets-off and observe-on/off (child ran `bash` to look around or wait), nested-off alpha and standalone-off no-session child (codemode calls looking for the absent `subagent_message` tool).
- openai-gpt: nested-off alpha, standalone-off both children (same codemode search with messaging off).
- anthropic-claude: none.

Everything else is `clean_yield`. Codemode is treated as transport: a call nested in a codemode script counts as itself (fixture `tool-start` events).

## Defects and contract gaps

All three are resolved on branch `comms/final-fixes`.

- **D1, no-session inbox left behind (all models). Resolved.** A `no-session` child's inbox, `<os.tmpdir()>/pi-subagents/sessions/<id>.jsonl.inbox/`, stayed after the child ended, while its session file was deleted. With messaging on it kept the claimed letter in `claimed/` (no transcript ever records it, so it is never deleted); with messaging off the pending letter stayed. Letters hold message bodies (mode 0600). Evidence of the defect: `*/standalone-on/summary.json` and `*/standalone-off/summary.json` (recorded "no-session child's session path and inbox after the run"), and `no-session-leftover-inboxes.txt` (the 10 folders these runs left, listed before they were deleted by hand).
  Fix: the child's receiver removes its inbox at `session_shutdown` with reason `quit` when Pi reports no session file (not on `reload`); the parent's `cleanupNoSessionSessionFile` (src/launch/prep.ts) removes the inbox with the temporary session path, which also covers a kill, a crash, messaging off and a letter written after the child quit. A send to an exited `no-session` child is refused with "It ran with no-session and kept no session file, so it cannot be resumed; launch a new subagent and put the message in its task." Scenario (c) was corrected for D1: before the fix, `standalone:off` required the no-session child's note to stay pending after the child exited, which the parent's cleanup now prevents. It now checks that the note waits pending and unclaimed while each child runs. The persisted standalone child's note must still be pending after it exits. In both modes, the no-session child's session path and inbox must be gone after the run (before the fix, this was recorded only, not checked). Rerun on the repaired tree with zai/glm-5.3:max and anthropic/claude-opus-5-5:high: on 23/23 and off 19/19 checks for both (`standalone-rerun/<family>/`). Pairs are `clean_yield`, except the zai `off` no-session child, which is `auxiliary` because it called codemode while looking for the absent tool. Regressions: `test/runtime/message-receiver-no-session.test.ts`, `test/launch/no-session-cleanup.test.ts`, `test/runtime/message-targets.test.ts`; red and green runs in `../final/d1-*.txt`.
- **D2, verifier attempts did not refuse at intake (all models). Resolved.** ADR 0006 delivery table: an attempt "has no inbox and refuses letters at intake". Observed before the fix: the attempt installed no receiver, so a letter written straight into `<attempt session>.inbox/` got no receipt (verdict `queued`) and stayed. The parent's `subagent_message` refuses the run before writing (checked), so only a non-tool writer reaches this. Evidence of the defect: `*/verifier-on/summary.json` (`attempts[].receipt`).
  Fix: an attempt gets a refuse-only intake (`src/runtime/attempt-intake-refusal.ts`): an unref'd poll, cleared at `session_shutdown`, claims each letter, deletes it unread and writes a `dropped` receipt "verifier attempts receive no messages". It creates no inbox and registers no tool. Scenario (d) now asserts `dropped` and that no copy of the letter stays; rerun after the fix with zai/glm-5.3:max (36 s) and anthropic/claude-opus-5-5:high (9 s), both pass (`d2-rerun/<family>/`). Regression: `test/runtime/attempt-intake-refusal.test.ts` (red and green runs, and a mutation run that removes the poll's `unref()`, in `../final/d2-*.txt`).
- **D3, stale live script. Resolved.** `scripts/test-e2e-live-parent-message.mjs` passed `{ label, sessionFile }` to `sendLetter`, whose recipient is `{ label, inbox }` since 82c5237aa (ticket 04). It now passes the child's inbox. Rerun with zai/glm-5.3:max: on, cutoff and off all pass (`../final/parent-message-rerun-zai.txt`). The other live scripts that call messaging helpers (`test-e2e-live-comms-matrix.mjs`, `test-e2e-live-child-message.mjs`) already pass inboxes.

Observations (not defects): models often call `hold_step` and `subagent_message` through codemode; receipts then name `codemode`, as ADR 0006 says (nested calls belong to the outer call). The `(d)` attempts still list `caller_ping` (ticket 08 not merged).

## Herdr scenarios

`env -u PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN -u PI_SUBAGENT_ENABLE_SET_TAB_TITLE -u PI_SUBAGENT_RENAME_TMUX_WINDOW -u PI_SUBAGENT_RENAME_TMUX_SESSION PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 PI_SUBAGENT_LIVE_MODEL=<ref> PI_SUBAGENT_LIVE_EVIDENCE_DIR=<dir> node scripts/test-live-herdr-comms-matrix.mjs reload escape observe-wake`

The first orchestrator run (validation-matrix worktree, `herdr-zai.txt`) failed all three scenarios on harness problems: the agent files were written after the parent started, so its catalog lacked them (escape and observe-wake parents answered "not found"; the reload parent had no agent at all and explored the file system instead of launching); the copied settings named the user's theme, which the temp config root does not carry. The script now writes every agent before a parent starts and drops the copied `theme` key; scenario (i) asserts the stopped-session contract of the final fixes, (h) checks one consumer, and (j) uses a manual-lifecycle interactive child (no `subagent_done`; the harness closes its tab). Child names stay under the 32-character cap.

- (h) `reload`: after `/reload` of the idle parent, the held child is released and sends a `request`. Asserted: receipt "idle; this request starts a turn", exactly one envelope for its letter id in the parent session, a parent run after the reload, no letter left in the parent's inbox (pending or claimed).
- (i) `escape`: the parent holds in `parent_hold`; Escape aborts the run (`agent_settled` aborted). The child's first request then gets "recorded without a turn because the session was stopped", the parent session records it once, and no parent run starts in a 20 s window. The human's next prompt starts a run; the child's second request then gets "idle; this request starts a turn" and wakes the parent.
- (j) `observe-wake`: `subagent_status` shows the interactive child `state: idle`; the parent's `request` gets "Accepted by <child> (idle; this request starts a turn)"; the child records it (relation parent) and a new run starts in the child.

Ticket 05 (branch `comms/05-mail-survives-crash-escape-reload`) changed (i) and added (k):

- (i) `escape`, ticket 05 form: the child sends three requests. The first arrives while the parent holds in `parent_hold`: receipt "Accepted by parent (running parent_hold for ...)", and the parent session does not hold it yet (the steer waits behind the tool call). Escape aborts the run and clears Pi's queues. Asserted: after the stopped run the parent session records the first request exactly once; no parent run starts until the human prompt; the second request gets "recorded without a turn because the session was stopped" and is recorded once; the first request's entry precedes the human's next prompt; the third request gets "idle; this request starts a turn" and wakes the parent; at the end each request has one envelope and the parent's inbox is empty. 11 checks.
- (k) `crash`: the parent launches an async background child that holds in `hold_step`, then sends it a note: receipt "Accepted by <child> (running ...)", the note is in the child's `claimed/` and not in its session file. The harness kills the child with SIGKILL (pid from its session marker); the note stays claimed and unrecorded, and the parent gets a failed result. The parent then calls `subagent_resume` on the child's session file. Asserted: the resumed process uses the same session file and records the note exactly once (relation parent, kind note), its model sees it, the parent holds one accepted `subagent_message` result for the note and no second one, and the child's inbox ends with no pending, claimed or receipt file. 8 checks.

| Scenario | zai/glm-5.3:max | anthropic/claude-opus-5-5:high |
| --- | --- | --- |
| (h) reload | pass (7/7 checks) | pass (7/7 checks) |
| (i) escape | pass (6/6 checks) | pass (6/6 checks) |
| (j) observe-wake | pass (4/4 checks) | pass (4/4 checks) |
| (i) escape, ticket 05 form | pass (11/11 checks) | pass (11/11 checks); the first attempt was refused by the provider before the child started (no check ran), rerun passed |
| (k) crash | pass (8/8 checks) | pass (8/8 checks) |

Evidence for the ticket 05 rows: `../05/herdr-zai/` and `../05/herdr-anthropic/`, with the session facts in `../05/herdr-zai.txt` and `../05/herdr-anthropic.txt`. Evidence for the other rows: `herdr-zai-glm/` and `herdr-anthropic-claude/` (`run.txt`, and per scenario `summary.json`, the parent and child sessions, the parent's event log and the fixture markers). Parent runs recorded after the reload: 1 for both models (the child's result landed in the wake's run).

Recorded, not asserted: both models answered the child's request with `subagent_message`. In (h), both answers came after the child had finished, and the tool refused them with the `subagent_resume` guidance. In (i), anthropic/claude-opus-5-5:high answered the second request after the child had ended (refused the same way), and zai/glm-5.3:max answered while the child still ran ("Accepted by escape-… (working)"). In an earlier debug run of (h), not kept, zai/glm-5.3:max then resumed the child with the answer as its task. Pair classification (scripts/AGENTS.md): `clean_yield` for every pair. Each child did its own steps, and the parents only launched, observed and messaged. The fixture's per-hold release (`<agent>.release-<n>`) is additive; `budgets:on` of the `pi -p` matrix still passes after it (`fixture-hold-index-check-budgets-on-anthropic.txt`).
