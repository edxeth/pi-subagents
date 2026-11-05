# Deferred-report invariant: evidence

Question: can a report that the Escape-safe delivery adapter holds across a coordinator child's settle boundary start its reply after the child already wrote its `done` verdict? Ticket: `../../issues/18-done-before-settle.md` ("Deferred delivery").

Tree: base `cc0b3ac26389aa3bda3ab249dbe837c8641fe1cf` (tree `fb3c01cf15ce7c8ea9123241cf17f22aa888cf8f`), plus test and documentation only; no source change. All runs: inherited `PI_SUBAGENT_*` unset, `TMPDIR` under the home disk, offline scripted providers, no model calls.

## Verdict

For a tracked child and for a background job: no. The report is held only after a run's last `agent_end`, and its source was still counted at that `agent_end`, so the coordinator staged no success; the settle writes no verdict even though the count is 0 by then and the report is still held. The report starts a new agent loop, whose `agent_start` clears any staged success and whose own `agent_end` stages the verdict. The order in time is the guarantee: a count of 0 at `agent_settled` does not mean nothing is held.

A delivery that no counted source backs (the synthetic `inject-P3` shape, count 0 at the hold) still gets an early verdict. That shape is not pinned as passing behaviour, and no current caller is known to produce it (see "Remaining uncertainty").

## Retained regression

`test/runtime/steer-survives-escape.test.ts`, "an auto-exit coordinator child writes done only after the model answered a report held across its settle boundary", with the fixture `test/support/coordinator-child-session.ts`. A real Pi `AgentSession` in TUI mode loads the child extension (`src/tools/subagent-done.ts`) first, the main extension (`src/index.ts`: running registry, published count, result router, Escape-safe adapter) second, and an extension that holds the first `agent_before_settle`. The tracked child is a `RunningSubagent` record in the real registry; its outcome goes through the production steer-back wiring (`wireSubagentSteerBack`) when the test resolves the watcher promise during the hold. No events are emitted by hand. The test asserts: count 1 at the hold, count 0 and the report not yet in the transcript after the router ran, a second agent loop, no sidecar when the request that carries the report starts, `done` with `outputTokens` 2 (both replies), the report recorded once, one shutdown request, no extension errors. It passes on the base tree: it protects an invariant, it does not fix a defect.

- `green.txt`: the case, pass (also stable 3 of 3 during development).
- `suite.txt`: the whole suite file, 35 of 35 pass.
- `mutation-count-at-agent-end.txt`: removing the count check at `agent_end` (`subagent-done.ts` agent_end handler) fails the case for the intended reason: `no verdict existed when the response to the report started`, actual `{ type: 'done', outputTokens: 1, ... }`. Source restored; `sha256sum -c` OK and `git diff -- src` empty afterwards.
- `mutation-survivors.txt`: two neighbouring mutations this case does not detect, by design. M2 (`agent_start` no longer clears staged success) is killed by `test/tools/subagent-done-recovery-supersede.test.ts` ("reports a permanent provider error from the continuation, not the staged success"). M3 (count re-check at `agent_settled` removed) survives this case and all `test/tools/subagent-done*.test.ts` suites; it guards a child or job that starts between `agent_end` and the settle, which this ticket does not test.

## Real-route matrix

`real-route-matrix-rerun.txt`: the validator's probe (`~/.cache/pi-settlement-boundaries/deferred-report/probe.mjs`, unchanged; report `~/.pi/artifacts/validator/deferred-report-repro-20261105-103330.md`) re-run against this tree. Real `subagent` tool launching a real `pi -p` child, real `background_command` job, real router and adapter. 14 route scenarios OK (no sidecar before the report's reply, final `outputTokens` equal to the number of requests, one shutdown request); the control `inject-P3` is PREMATURE-DONE as expected. The 15 race offsets of the original report were not re-run here.

## Remaining uncertainty

- Executed routes: result router (tracked child, real and in-process), background-job report. Checked by reading only: attention alerts, verified-run adoption (sends before it leaves its registry), reload replay (`resumeParentDelivery`). Not tested: letters (sent with `pi.sendMessage`, not through the adapter), a child launched or resumed after the verdict, `/reload` during settlement, overlap with compaction or a timeout.
- The regression covers the TUI pane child. Print mode has no adapter hold (the durable turn holds instead); the probe's `*-print` scenarios cover it, no retained test does.
- No real parent: the pane-path limit in ticket 18 ("Evidence scope for the pane path") still applies.
- No property-based test: the repository has no property-testing library, and the invariant is an event order of one session, not a property over generated inputs.
