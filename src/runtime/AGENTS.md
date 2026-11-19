# src/runtime/AGENTS.md

- A report to the parent is sent with `{ triggerTurn: true, deliverAs: "steer" }` (`src/runtime/result-router.ts`): Pi keeps `nextTurn` messages until the operator's next prompt and ignores `triggerTurn` for them.
- Pi exits with code 0 when model calls fail after retry exhaustion; a child result with `errorMessage` is a failure whatever its exit code (`src/runtime/state.ts`).
- A child the runtime killed is never a success, even after a clean exit or an ordinary `done` written on our SIGTERM: read the child's own verdict before the signal goes out (`background-watch.ts`, `interactive-watch.ts`).
- A pid or a process group id alone proves nothing, because the kernel reuses them. Signal a group only while a recorded member (pid and start time, `startedNear`) is seen in it, and treat a pid listed with another birth as unproven, never as gone (`background-job-sweep.ts`, `background-jobs.ts`).
- SIGKILL escalation and the stop verdict run on fixed timers, never behind a `ps` scan, which can answer slowly or time out (`background-shutdown.ts`, `background-job-group.ts`).
- Pi's `agent_before_settle` replaces the boundary's entries with each handler's returned list: a handler returns the earlier handlers' entries plus its own (`attention-alerts.ts`, `durable-turn.ts`, `message-receiver.ts`).
