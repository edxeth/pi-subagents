# 06: Context and loop limits

**What to build:** Structural limits keep messaging from flooding a context or looping: body at most 2 KiB; at most 8 messages per sender and receiver pair per task; per receiver at most 24 messages and 24 KiB rendered (header included) per task; at most 4 wakes per task; identical text with an identical `reply_to` dropped. Budgets reset only on new task input (a launch, a resume with a new task, the human's prompt), never on a wrap-up, restart or reload. Every refusal names the budget that refused it. Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 03 (Parent messages a running child)

**Status:** done

- [x] Two agents exchanging different messages slowly stop at the pair cap, and the receipt names it. (Proven for the parent-to-child direction, the only one that exists before ticket 04: `test/runtime/message-budgets.test.ts`. The child-to-parent receiver of ticket 04 must call `admitLetterToTask` too.)
- [x] Four senders into one receiver stop at the receiver caps. (Proven at `admitLetterToTask`: the receiver's default rule admits only the parent until tickets 04 and 12.)
- [x] Multibyte text and long paths respect the byte caps, header counted.
- [x] Budgets survive a reload and reset on a resume with a new task.
- [x] The same short answer to two different questions is not dropped.
- [x] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.

Resolution: done. Merge commit 9e9215ca0 on feat/comms (src/runtime/message-budgets.ts, src/session/message-budget-record.ts, src/runtime/task-scope.ts; budgets stored per task in the task-budget sidecar; the final-phase merge 1e8e91aa7 made the sidecar lazily written). Review: ~/.pi/artifacts/reviewer/comms-06-review-20261026-233320.md (APPROVE after one repair round, tree 716f8ab3). Evidence: .scratch/subagent-comms/validation/06/ (round1 red/green, mutations.md, focused and one-process runs, verify-9e9215ca0.log: 2974 pass, 0 fail); the pair budget was also proven live in the matrix scenario (f) with glm, opus and sol (.scratch/subagent-comms/validation/matrix/). Final adversarial reviews: comms-final-astra-20261027-021409.md and comms-final-fable-20261027-022424.md (both APPROVE, tree 1c7ffc665cc39b7b6c5a56840ad6eae858c9f606).
