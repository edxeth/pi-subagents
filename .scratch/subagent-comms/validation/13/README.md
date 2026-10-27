# Ticket 13 validation: observe anyone below you

Worktree `/home/devkit/pi-subagents-comms/13-observe-anyone-below`, branch `comms/13-observe-anyone-below`, base feat/comms 4e534476b. Date 2026-10-27.

## Red before green

- `red-tree-addressing-on-base.txt`: the enumerated-tree oracle tests for "is a descendant of" and the observation resolver, run with the src changes stashed: the module `src/runtime/observed-members.ts` does not exist.
- `red-descendants-on-base.txt`: `test/tools/subagent-status-descendants.test.ts` with the src changes stashed: 12 of 14 fail with ticket 09's "No running subagent matches ..." or the direct-children roster. The 2 that pass pin behavior that already held: needs-attention alerts only about direct children, and the messaging-off fallback (no tree directory: direct children only).
- `mutation-sibling-is-descendant.txt`: one deliberate mutation (`isDescendantOf` also accepts a sibling), reverted after the run: 7 tests fail, among them the oracle over every member pair and the coordinator's sibling and cousin refusals.

The tool-level red was taken after the implementation was written (the src changes stashed); the pure slice (`isDescendantOf`, the observation resolver) was written test-first.

## Live test: `npm run test:e2e-live-observe-descendant` (`scripts/test-e2e-live-observe-descendant.mjs`)

Command shape (every enclosing `PI_SUBAGENT_*` unset):

    env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') [PI_SUBAGENT_DISABLE_OBSERVATION=1] PI_SUBAGENT_LIVE_MODEL=<model> PI_SUBAGENT_LIVE_EVIDENCE_DIR=<dir> node scripts/test-e2e-live-observe-descendant.mjs on|off

Pattern: a `pi -p` top level launches a coordinator (`spawning: observe-grandchild`); the coordinator calls `subagent_status` with `who: "parent"` (a non-descendant, the control in a real child process), then launches one grandchild that holds in `hold_step`. A `pi -p` parent sits in its sync wait, so the script stands in for the top-level session (as `test-e2e-live-tree-message.mjs` does): it creates the session file, registers the real `registerParentMessaging` and `registerSubagentStatusTool` in-process, runs `session_start`, opens the inbox and the tree (owning the session through the lock), then starts `pi -p --session <file>`. While the grandchild holds, the stand-in calls the real tool: roster, status and steps of `root/<coordinator>/<grandchild>`, and controls `root` (itself) and `parent` (none).

| Model | Mode | Outcome | Seconds | Classification (top/coord, coord/grand) | Evidence |
| --- | --- | --- | --- | --- | --- |
| zai/glm-5.3:max | on | pass (15/15 checks) | 74 | clean_yield, clean_yield | `live-glm/grandchild-on/`, `live-glm/run-on.log` |
| zai/glm-5.3:max | off (`PI_SUBAGENT_DISABLE_OBSERVATION=1`) | pass | 86 | auxiliary, "duplicate" (see below) | `live-glm/grandchild-off/`, `live-glm/run-off.log` |
| anthropic/claude-opus-5-5:high | on | pass | 26 | clean_yield, clean_yield | `live-opus/grandchild-on/`, `live-opus/run-on.log` |
| anthropic/claude-opus-5-5:high | off | pass | 20 | clean_yield, clean_yield | `live-opus/grandchild-off/`, `live-opus/run-off.log` |

`runs.json` in each model folder holds only the last run (the script rewrites it per invocation); the per-run `summary.json` files hold every run.

Facts read from the session JSONL and the fixture logs:

- On, both models: the stand-in's roster lists `root/observe-hub` then `root/observe-hub/held-grand`; the grandchild's status by tree path shows `state: running tools`, `running: hold_step` (Opus ran it inside codemode: `(inside codemode …)`), the line `alerts: none for you: needs-attention alerts about held-grand go only to its parent, observe-hub.`; the steps view shows the open `hold_step` call. `root` is refused (`is you; you observe only the members below you`), `parent` is refused with the observable list. The coordinator's session JSONL holds one `subagent_status` tool result, `isError: true`: `Refused: root (top-level session, id root, root) is not below you in the tree: a member observes only its own descendants (its children, their children and deeper). You can observe: nobody.` The grandchild wrote `<session>.state`; the tree directory has records for root, the coordinator and the grandchild.
- Off, both models: the stand-in registers no `subagent_status`; the coordinator's and grandchild's active tools lack it; the coordinator made no call; no `.state` file beside the grandchild's session.
- GLM off classification: the coordinator, finding no `subagent_status` tool, called `codemode` once to search for it (its timeline, entry #9: `NO_SUBAGENT_STATUS_TOOL`) and then skipped the step as told. `classifyPair` counts that search as non-coordination work, so the pair reads "auxiliary" and "duplicate"; nobody did the grandchild's `hold_step` work but the grandchild.
