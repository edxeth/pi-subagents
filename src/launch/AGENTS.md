# src/launch/AGENTS.md

- Pass a child's thinking level in its own `--thinking` flag: Pi reads `--model id:high` as a registered model whose id is `id:high`.
- When `extensions:` replaces a granted child's extension set, `src/launch/prep.ts` loads pi-subagents after the listed extensions, so a later extension cannot drop the spawning tools.
- Implied built-in extensions are expanded once, in `buildChildLaunchPlan` (`src/launch/child-launch-plan.ts`); launch metadata, the session entry, the env var, resume and timeout wrap-up replay that list and never derive it again.
- The seeded session header's cwd becomes the child's project root, so a forced-cwd child (`src/launch/seed-child-session.ts`) records where it actually runs, not the blueprint cwd.
- Pi reads a plain `--tools` list as an allowlist that also filters extension tools (`_isAllowedTool` in `core/agent-session.js`), so a narrowed `tools:` list carries `subagent_message` and `subagent_done`; only `deny-tools` takes them out.
- The launch params `forcedCwd`, `launchEnv` and `sessionFile` are runtime-only: the model-callable `subagent` tool strips them at its boundary (`stripInternalLaunchOverrides` in `src/launch/launch-overrides.ts`) and its schema never advertises them.
- `src/launch/child-launch-env.ts` is the only module that names a variable a launcher writes: fresh launch, resume and timeout wrap-up each pass a complete `ChildLaunchFacts` to `childLaunchEnv`, and every reader calls its typed reader. State `INHERITED` for a fact whose value passes down from the agent's `env` or the launcher. An operator setting that one feature reads and no launcher writes stays a named constant with its reader in that feature.
