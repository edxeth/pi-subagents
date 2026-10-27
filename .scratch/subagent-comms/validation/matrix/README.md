# Tree-messaging validation matrix (2026-10-27)

Branch `comms/validation-matrix`, based on feat/comms 881b23340. Scripts:

- `scripts/test-e2e-live-comms-matrix.mjs` (`npm run test:e2e-live-comms-matrix -- [scenario[:on|off]...]`), `pi -p` based.
- `scripts/test-live-herdr-comms-matrix.mjs` (`npm run test:live-herdr-comms-matrix -- [reload] [escape] [observe-wake]`), Herdr based, needs `PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1`. **Not run here**: lint and `node --check` only. The orchestrator runs it in Herdr panes.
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
| (c) standalone + no-session children | on | pass (203 s) | pass (26 s) | pass (30 s) |
| (c) standalone + no-session children | off | pass (89 s) | pass (23 s) | pass (32 s) |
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

- **D1, no-session inbox left behind (all models).** A `no-session` child's inbox, `<os.tmpdir()>/pi-subagents/sessions/<id>.jsonl.inbox/`, stays after the child ends, while its session file is deleted. With messaging on it keeps the claimed letter in `claimed/` (no transcript ever records it, so it is never deleted); with messaging off the pending letter stays. Letters hold message bodies (mode 0600). `cleanupNoSessionSessionFile` (src/launch/prep.ts) removes only the `.jsonl`. Evidence: `*/standalone-on/summary.json` and `*/standalone-off/summary.json` (recorded "no-session child's session path and inbox after the run"), and `no-session-leftover-inboxes.txt` (the 10 folders these runs left, listed before they were deleted by hand).
- **D2, verifier attempts do not refuse at intake (all models).** ADR 0006 delivery table: an attempt "has no inbox and refuses letters at intake". Observed: the attempt installs no receiver, so a letter written straight into `<attempt session>.inbox/` gets no receipt (verdict `queued`), the writer creates the inbox folder, and the letter stays. The parent's `subagent_message` refuses the run before writing (checked), so only a non-tool writer reaches this. Evidence: `*/verifier-on/summary.json` (`attempts[].receipt`).
- **D3, stale live script (code reading, not run).** `scripts/test-e2e-live-parent-message.mjs` passes `{ label, sessionFile }` to `sendLetter`, whose recipient is `{ label, inbox }` since 82c5237aa (ticket 04); `writeLetter(undefined, …)` throws, so its scenarios cannot pass as written. Not fixed (out of scope).

Observations (not defects): models often call `hold_step` and `subagent_message` through codemode; receipts then name `codemode`, as ADR 0006 says (nested calls belong to the outer call). The `(d)` attempts still list `caller_ping` (ticket 08 not merged).

## Herdr scenarios (for the orchestrator)

`PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 PI_SUBAGENT_LIVE_MODEL=<ref> PI_SUBAGENT_LIVE_EVIDENCE_DIR=<dir> npm run test:live-herdr-comms-matrix`

- (h) `reload`: asserts one envelope for the child's request after `/reload`, the receipt "idle; this request starts a turn", and a parent run after the reload; records the number of parent runs.
- (i) `escape`: asserts the note was accepted naming `parent_hold`, the abort, and the child's result after the next prompt; records whether the envelope is in the parent transcript after the abort and at the end (ticket 05 not merged).
- (j) `observe-wake`: asserts `subagent_status` shows the interactive child idle, the request receipt "starts a turn", and the child's answer run.
