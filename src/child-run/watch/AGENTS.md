# src/child-run/watch/AGENTS.md

- A child the runtime killed is never a success, even after a clean exit or an ordinary `done` written on our SIGTERM: read the child's own verdict before the signal goes out (`takeExit` in `background-watch.ts`, `watchPaneGeneration` in `interactive-watch.ts`).
