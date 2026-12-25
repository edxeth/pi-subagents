# src/launch-contract/AGENTS.md

- `src/launch-contract/child-launch-env.ts` is the only module that names a variable a launcher writes: fresh launch, resume and timeout wrap-up each pass a complete `ChildLaunchFacts` to `childLaunchEnv`, and every reader calls its typed reader. State `INHERITED` for a fact whose value passes down from the agent's `env` or the launcher. An operator setting that one feature reads and no launcher writes stays a named constant with its reader in that feature.
