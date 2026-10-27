# 14: Wait for answers live

**What to build:** A child that asked a question can wait for the answer instead of ending. An interactive auto-exit child stays open while its question is open, as it already does while its own children run, and the reply wakes it. A background child waits through a cancellable, bounded mechanism (choose between a hold before exit and an explicit wait tool, with process-signal cancellation) with an absolute deadline separate from the timeout and idle budgets. Late replies arrive as ordinary messages marked late. Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 08 (Questions replace caller_ping)

**Status:** ready-for-agent

- [x] Escape and operator takeover end the wait promptly. (test/tools/answer-hold.test.ts through the real child extension; live in Herdr: `test:live-herdr-wait-answer` takeover, zai/glm-5.3:max and anthropic/claude-opus-5-5:high, validation/14/live-results.md)
- [x] SIGTERM during a background wait exits promptly. (test/tools/answer-wait-process.test.ts, real `pi -p` process; live runs: exit 143 within about 30 ms)
- [x] Reaching the deadline ends the run as "needs input", never as a timeout. (answer-wait-process.test.ts, answer-hold.test.ts, the new precedence row; mutation checks in validation/14/mutation-checks.txt)
- [x] Late and duplicate replies are handled; a wait cycle is refused. (test/runtime/reply-standing.test.ts, test/runtime/wait-question-cycle.test.ts)
- [x] Live test built from `scripts/live-test-common.mjs` (registered as a `test:*` script), feature on and off, with at least two of the user-named models from different families (`zai/glm-5.3:max`, `anthropic/claude-opus-5-5:high`, `openai/gpt-6.1-sol:high`, passed through `PI_SUBAGENT_LIVE_MODEL`, never hardcoded); parent and child session JSONL read and the outcome recorded in the handoff. (pi -p: `test:e2e-live-wait-answer`; Herdr TUI: `test:live-herdr-wait-answer` answer, takeover, deadline and off; both in validation/14/live-results.md)
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.

Not started (2026-10-27, orchestrator): blocked by ticket 02 (marked blocked after its third review round; see its Blocker line), directly or through tickets 05 and 08. The merged first slice (tickets 01, 03, 04, 06, 07, 09, 11) is at feat/comms 1e8e91aa7.
