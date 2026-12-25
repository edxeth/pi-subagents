# src/mux/AGENTS.md

- Call the `herdr-core` binary, never `hc`: some window managers ship their own `hc`.
- A cleanup of hosted terminals judges only their owner label (`<pid>@<hostname>`), never whether the parent's terminal still runs: Pi often runs in a shell terminal that outlives it. `src/mux/hosted-terminal-owner.ts` alone names the hosted-terminal labels and reads the owner value; `herdr-core-reaper.mjs`, which runs without the type loader, gets them as arguments.
