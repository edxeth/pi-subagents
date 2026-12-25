# src/process/AGENTS.md

- A compiled Bun app runs a script only in runtime mode (`BUN_BE_BUN=1`), so `src/process/script-argv.ts` sets it on every script command under any Bun; the child's environment still comes from the capsule.
