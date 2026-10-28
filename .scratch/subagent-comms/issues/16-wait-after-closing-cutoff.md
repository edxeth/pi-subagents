# 16: A wait for the answer after the closing cutoff runs with no inbox reader

**What to fix:** A background (`pi -p`) child's receiver stops reading its inbox at the closing cutoff (`agent_before_settle` with no child left: `src/runtime/message-receiver.ts`, the `cutOff` flag), and Pi gives the model one more request to act on what the cutoff drained. When the model asks its parent a question in that request and then calls `subagent_wait_answer`, the question goes out on the live path, but no runtime reads the reply: the wait runs to its reply deadline (600 s by default) and only then records "needs input" with the question.

**Blocked by:** none (found in the adversarial design review of the wait gaps, 2026-10-28; see `~/.pi/artifacts/reviewer/wait-gaps-design-20261028-204716.md` superseded by `wait-gaps-design-20261028-204038.md`, P1 "A continuation after the closing cutoff can wait with no receiver").

**Status:** done

- [x] Decided: reopen reception for the wait (keeps the live path), the same mechanism a durable-turn continuation that launches a child uses (`reopenAfterCutoff`); the next boundary cuts off again.
- [x] Regression test with a real `pi -p` child (`test/support/answer-wait-child.ts`, `askAgainAfterCutoff`: a fixture extension loaded before the child extension writes a note in its `agent_before_settle` handler, so the cutoff drains it; the model asks and waits in the added request): red before the fix (the run ended at the 8 s reply deadline with 5 model requests), green after (6 requests, the answer in the last, sidecar `done`).
- [x] README "Waiting for the answer" and "Messaging a running child", ADR 0006 "Delivery by receiver state" (print-mode cutoff row) describe the behavior.

Resolution: done (2026-10-28). `InboxReceiver.reopenForWait` in `src/runtime/message-receiver.ts`, called by `subagent_wait_answer` at entry (`src/tools/answer-wait-tool.ts`); the wake and one-shot predicates moved to `src/runtime/receiver-wake-rule.ts` to keep the receiver under the 600-line limit.
