# 16: A wait for the answer after the closing cutoff runs with no inbox reader

**What to fix:** A background (`pi -p`) child's receiver stops reading its inbox at the closing cutoff (`agent_before_settle` with no child left: `src/runtime/message-receiver.ts`, the `cutOff` flag), and Pi gives the model one more request to act on what the cutoff drained. When the model asks its parent a question in that request and then calls `subagent_wait_answer`, the question goes out on the live path, but no runtime reads the reply: the wait runs to its reply deadline (600 s by default) and only then records "needs input" with the question. The same outcome 600 s sooner is available: refuse the wait (or end it at once) while the receiver is cut off, with a result that says the question is recorded as "needs input" at the end of the run. Alternatively reopen the inbox for the wait, as `reopenAfterCutoff` does for a continuation that launched a child.

**Blocked by:** none (found in the adversarial design review of the wait gaps, 2026-10-28; see `~/.pi/artifacts/reviewer/wait-gaps-design-20261028-204038.md`, P1 "A continuation after the closing cutoff can wait with no receiver").

**Status:** open

- [ ] Decide: refuse the wait after the cutoff (cheapest, same outcome) or reopen reception for it (keeps the live path).
- [ ] Regression test with a real `pi -p` child (`test/support/answer-wait-child.ts`) whose scripted model asks and waits in the request after the cutoff: red on the current tree (the run lasts until the deadline).
- [ ] README "Waiting for the answer" and ADR 0006 "Delivery by receiver state" (the print-mode rows) describe the behavior.
