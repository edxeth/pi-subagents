# 13: Observe anyone below you

**What to build:** A member observes any of its descendants, grandchildren and deeper, through the tree directory, with the same levels as ticket 09. Alerts still go only to the direct parent; deeper observers are told they get no alerts.

**Blocked by:** 09 (Observe direct children), 12 (Message anyone in the tree)

**Status:** done

- [x] The top-level session reads a grandchild's status and steps.
- [x] Non-descendants are refused.
- [x] Live test built from `scripts/live-test-common.mjs` (registered as a `test:*` script), feature on and off, with at least two of the user-named models from different families (`zai/glm-5.3:max`, `anthropic/claude-opus-5-5:high`, `openai/gpt-6.1-sol:high`, passed through `PI_SUBAGENT_LIVE_MODEL`, never hardcoded); parent and child session JSONL read and the outcome recorded in the handoff.
- [x] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.

Resolution: done (2026-10-27). Merge commit 52fb26a03 on feat/comms (tree 03b976e1): subagent_status resolves `who` to any descendant through the tree directory (member id, run id, tree path, unique name; ticket 12's resolver with observation wording); non-descendants refused naming the rule with the observable list; the roster lists running descendants at any depth, direct children first, with the path; status, steps and transcript for every descendant, status only for no-session members, exited with last known facts for ended records; a deeper observer's digest says alerts go only to the direct parent; without a tree directory the ticket 09 behavior is unchanged (test/tools/subagent-status-descendants.test.ts; the enumerated-tree oracle extended to 'is a descendant of'). Review: ~/.pi/artifacts/reviewer/comms-13-review-20261027-164521.md (no P0/P1, tree 03b976e1; final binding APPROVE tree a3aadc4e with the serialized verify on 52fb26a03: 3311 pass, 5 skipped, 0 fail; validation/13/verify-03b976e1.log). Live: validation/13/ (pi -p observe-descendant 4/4 with glm and opus, on and off; the script stands in for the top-level session as the tree-message script does).
