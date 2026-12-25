# src/child/AGENTS.md

- A child-graph `before_agent_start` handler on Pi >= 0.86 (`rendersFromPromptOptions` in `src/session/prompt-sections.ts`) writes its text into `systemPromptOptions.sections` and returns no `systemPrompt`: a returned prompt freezes it and drops the sections later extensions add.
