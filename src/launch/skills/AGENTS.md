# src/launch/skills/AGENTS.md

- Pi passes the same skill objects and the same cached base prompt on every turn, so `src/launch/skills/skill-visibility.ts` renders the "before" section from the flags captured before its first correction and reconciles on every turn; it never writes skill files, which skill managers own.
