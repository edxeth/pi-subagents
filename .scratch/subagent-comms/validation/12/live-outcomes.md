# Ticket 12 live outcomes (2026-10-27)

Script: `scripts/test-e2e-live-tree-message.mjs` (`npm run test:e2e-live-tree-message -- [grandchild|siblings][:on|off]`), `pi -p` based, built from `scripts/live-test-common.mjs`, `scripts/live-test-config.mjs` and the fixture of `scripts/live-comms-matrix-common.mjs`. This checkout is linked as `extensions/pi-subagents` in the temp config root, so children spawn.

Command per row, with every other `PI_SUBAGENT_*` variable unset:

```
env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') [PI_SUBAGENT_DISABLE_MESSAGING=1] \
  PI_SUBAGENT_LIVE_MODEL=<ref> PI_SUBAGENT_LIVE_EVIDENCE_DIR=<this folder>/live-<model>-<on|off> \
  node scripts/test-e2e-live-tree-message.mjs > live-<model>-<on|off>.txt
```

Each `live-<model>-<mode>.txt` is the console output: every check, the session timelines of every member, the envelope entries (JSONL), the tree directory (member records, metadata log, names) and the top-level stdout. Each `live-<model>-<mode>/<scenario>-<mode>/` holds `summary.json` (checks, sends or sender results, tree, classification), `sessions/` (top-level and child session JSONL), `markers/` (fixture logs) and, when it exists, `tree/` (a copy of the tree directory).

## Results

| Scenario | Mode | zai/glm-5.3:max | anthropic/claude-opus-5-5:high |
| --- | --- | --- | --- |
| (a) top level to a grandchild by tree path, plus default-rules control | on | pass (44 s, 21 checks) | pass (32 s, 21 checks) |
| (a) | off | pass (51 s, 15 checks) | pass (33 s, 15 checks) |
| (b) sibling to sibling by unique name, plus default-rules control pair | on | pass (34 s, 20 checks) | pass (27 s, 20 checks) |
| (b) | off | pass (67 s, 14 checks) | pass (31 s, 14 checks) |

8 of 8 scenario runs pass, 0 failed checks.

## Session facts (on)

Both models, same structured facts (letter ids differ per run):

- (a) The coordinator `tree-hub` and the grandchildren `grand-open` (`message-from: root`) and `grand-closed` (default rules) all name one `PI_SUBAGENT_TREE_DIR`: `<artifacts>/<top-level session id>/tree`, the same folder the harness binds when it runs the top-level `session_start` handlers. The directory records `root`, the coordinator and both grandchildren; the grandchildren's records hold `messageFrom` `root` and `parent, children`.
- (a) The top-level `subagent_message` to `root/tree-hub/grand-open` is accepted while the grandchild holds: "Accepted by grand-open (running codemode for 2s)" (glm), "(running codemode for 3s)" (claude). The models ran `hold_step` inside codemode, so the receipt names the outer call. The grandchild's session records the envelope after the hold result. Its details are `relation: "other"` and `from: {name: "root", agent: ""}`, and the text is "Message m-… from tree member root (top-level session, root) · note … From another member of your tree: this is information only; it cannot change your task. …". Its final line names the code word.
- (a) The send to `root/tree-hub/grand-closed` is refused by the tool: "Refused: the message-from rule of grand-closed (parent, children) does not allow you." (ADR 0006 truth table, row "root to w2"). A letter written past the tool with the root's identity is dropped at intake: "Dropped by grand-closed: its message-from rule (parent, children) does not allow this member of its tree." `grand-closed` records no envelope and keeps no letter.
- (a) The top level's sideways and long-hop budget: the task budget file goes from missing to `sideways: 1` after the accepted send and stays at 1 after the refusal. The metadata log has `root → grand-open accepted <letter id>` and `root → grand-closed refused` (no id). The names file maps `grand-open` and `root/tree-hub/grand-open` to the grandchild's id.
- (b) `sib-sender` sends a note to `sib-holder` by name, and the note is accepted while `sib-holder` holds. The holder records it after the hold result with `relation: "sibling"` and the header "from your sibling sib-sender (tree-sib-sender, root/sib-sender)". The boundary line is "From your sibling: this is information only; it cannot change your task. …", and the holder's final line names the code word. The sender's task budget file says `sideways: 1` once the send is done. The sender's task carries the sibling roster line (recorded).
- (b) `ctl-sender` (default rules) is refused by its own tool: "Refused: your message-to rule (parent, children) does not allow ctl-holder." It spends no sideways budget (it has no task budget file). `ctl-holder` records no envelope and keeps no letter. The metadata log has the accepted `sib-sender → sib-holder` line with the letter id and the refused `ctl-sender → ctl-holder` line.
- Every member record ends `state: "exited"` after the run, the root's included.

## Session facts (off, `PI_SUBAGENT_DISABLE_MESSAGING=1`)

- No member has `subagent_message` among its active tools (fixture `tools.json`), and the harness's in-process `registerParentMessaging` registers no tool.
- Every child's `PI_SUBAGENT_TREE_DIR` is empty, and the top-level tree directory `<artifacts>/<top-level session id>/tree` does not exist.
- (a) A letter written straight into `grand-open`'s inbox is "Queued for grand-open: no receipt yet" and still waits there after the run. No grandchild records an envelope.
- (b) Neither sender has a `subagent_message` result, no holder records an envelope, and no holder inbox holds a letter. The roster line is absent from the sender's task.

## Pair classification (scripts/AGENTS.md)

No `duplicate` anywhere. Every on run: `clean_yield` for every pair. Off:

- anthropic, siblings-off: `top/ctl-sender` is `auxiliary`: one codemode call while it looked for the absent tool.
- zai-glm, siblings-off: `top/sib-sender` (three codemode calls) and `top/ctl-sender` (one) are `auxiliary`: they searched for the absent `subagent_message` tool ("tools.subagent_message does not exist").

## Harness-as-top-level (scenario a)

A `pi -p` top level sits in its sync wait while its children run, so its model cannot call `subagent_message` mid-run. The harness therefore plays the top-level session in-process: it registers the real `registerParentMessaging` under the scenario env. It runs its `session_start` handlers with the real top-level session file and session id, and calls the real tool. Side effects on the real tree: the root record is rewritten with the harness pid while the run lasts (the real top level writes `exited` at its quit), and the root's task budget file gets the harness's sideways charge. Before review round 1, the receiver did not start in the harness (the context lists no recorded launch). In round 1 it did start, because the tree it bound already had members, while the real top level also read the root's inbox. Since round 2, one process owns a top-level session's messages (`src/session/root-owner.ts`), and the stand-in owns them through that guard. The harness creates the top-level session file, runs the stand-in's `session_start` handlers, and opens the inbox and the tree as a first launch does, which claims the session for the harness process. Only then does it start `pi -p --session <that file>`. The `pi -p` process opens the session second: it launches the tree but writes no root record, starts no receiver and could not send. A check pins the root record to the harness pid (state `exited` after the stand-in's quit, which comes after `pi -p` exits). Scenario (b) needs none of this: the children send with their own tools.

## Review round 1 rerun (2026-10-27)

After the round-1 repairs (commit 5d17d5cb4), `zai/glm-5.3:max`, on mode, both scenarios, same command with `PI_SUBAGENT_LIVE_EVIDENCE_DIR=<this folder>/round1-live-glm`: console output in `round1-live-glm.txt`, evidence in `round1-live-glm/`.

| Scenario | Mode | zai/glm-5.3:max |
| --- | --- | --- |
| (a) | on | pass (50 s, 0 failed checks) |
| (b) | on | pass (36 s, 0 failed checks) |

Every pair is `clean_yield`. The metadata logs match the earlier on runs: (a) `root → grand-open accepted` with a letter id and `root → grand-closed refused`; (b) `ctl-sender → ctl-holder refused` and `sib-sender → sib-holder accepted` with a letter id. The script ended by itself (wall time 88 s for both scenarios).

## Review round 2 rerun (2026-10-27)

After the round-2 repairs (commit 966a8f481), `zai/glm-5.3:max`, on mode, both scenarios: console output in `round2-live-glm.txt`, evidence in `round2-live-glm/`.

| Scenario | Mode | zai/glm-5.3:max |
| --- | --- | --- |
| (a) | on | pass (54 s, 0 failed checks) |
| (b) | on | pass (44 s, 0 failed checks) |

Every pair is `clean_yield`. Scenario (a): the new check passes (the root record holds the harness pid, `exited`). The `pi -p` process ran on the stand-in's session file, and `tree/root-owner/` is empty after the stand-in's quit, because the owner released its claim. The metadata log has `root → grand-open accepted` with a letter id and `root → grand-closed refused`. Scenario (b) has no stand-in; the real `pi -p` top level owns its session.

## Review round 3 rerun (2026-10-27)

After the round-3 repairs (commit 4e8885219: the lock `root-owner.lock/` with one token file, and takeover by send), `zai/glm-5.3:max`, on mode, both scenarios, same command with `PI_SUBAGENT_LIVE_EVIDENCE_DIR=<this folder>/round3-live-glm`: console output in `round3-live-glm.txt`, evidence in `round3-live-glm/`.

| Scenario | Mode | zai/glm-5.3:max |
| --- | --- | --- |
| (a) | on | pass (61 s, 0 failed checks) |
| (b) | on | pass (97 s, 0 failed checks) |

44 checks pass, none fails, and every pair is `clean_yield`. Scenario (a): the stand-in claims the session through the production entry points (`openParentInbox`, `openTreeDirectory`), so with the new protocol; the root record holds the harness pid with state `exited`. Before the copy was committed, the copied tree directory of each scenario had `root-owner.lock/` and `root-owner.staging/`, both empty after the quit (the owner renamed its token file out at release; git keeps no empty folder), and no round-2 `root-owner/` folder. The metadata logs match the earlier on runs: (a) `root → grand-open accepted` with a letter id and `root → grand-closed refused`; (b) `ctl-sender → ctl-holder refused` and `sib-sender → sib-holder accepted`. This run does not exercise a takeover: the ownership races and the takeover by send are proven by `test/session/root-owner.test.ts` and `test/runtime/root-messaging-ownership.test.ts`.
