# src/tools/AGENTS.md

- Every tool pi-subagents registers uses `SUBAGENT_TOOL_EXPOSURE` (model-only) except `background_command`: their turn and delivery contracts hold only for calls the model makes itself, not for calls from a codemode script.
- `test/agents/registration-gating.test.ts`, `src/tools/test/config.test.ts` and `test/runtime/resume-grant.test.ts` pin the registered tool names, their exposure and the narrowed `--tools` string: update them with a new or renamed tool.
- A child-graph `before_agent_start` handler on Pi >= 0.86 (`rendersFromPromptOptions`) writes its text into `systemPromptOptions.sections` and returns no `systemPrompt`: a returned prompt freezes it and drops the sections later extensions add.
- `src/tools/worktree-child-hooks.ts` reaches `src/tools/worktree-child.ts` only through its dynamic import, so a child without a worktree never loads Git, `ps` or record code.
