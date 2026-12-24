# src/child-run/AGENTS.md

- A report to the parent is sent with `{ triggerTurn: true, deliverAs: "steer" }` (`src/child-run/result-router.ts`): Pi keeps `nextTurn` messages until the operator's next prompt and ignores `triggerTurn` for them.
- Pi exits with code 0 when model calls fail after retry exhaustion; a child result with `errorMessage` is a failure whatever its exit code (`src/child-run/state.ts`).
