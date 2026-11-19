# src/mux/AGENTS.md

- Call the `herdr-core` binary, never `hc`: some window managers ship their own `hc`.
- A cleanup of hosted terminals judges only their owner label (`<pid>@<hostname>`), never whether the parent's terminal still runs: Pi often runs in a shell terminal that outlives it.
