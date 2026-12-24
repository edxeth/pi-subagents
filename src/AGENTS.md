# src/AGENTS.md

- SIGKILL escalation and the stop verdict run on fixed timers, never behind a `ps` scan, which can answer slowly or time out (`src/process/background-shutdown.ts`, `src/jobs/background-job-group.ts`).
- Pi's `agent_before_settle` replaces the boundary's entries with each handler's returned list: a handler returns the earlier handlers' entries plus its own (`src/alerts/attention-alerts.ts`, `src/child-run/durable-turn.ts`, `src/messaging/message-receiver.ts`).
