# src/tools/AGENTS.md

- Every tool pi-subagents registers uses `SUBAGENT_TOOL_EXPOSURE` (model-only) except `exec_command`: their turn and delivery contracts hold only for calls the model makes itself, not for calls from a codemode script.
- `test/agents/registration-gating.test.ts`, `src/child/test/config.test.ts` and `test/resume/resume-grant.test.ts` pin the registered tool names, their exposure and the narrowed `--tools` string: update them with a new or renamed tool.
- Pi reads a plain `--tools` list as an allowlist that also filters extension tools (`_isAllowedTool` in `core/agent-session.js`), so `getSubagentToolLaunchArgs` (`src/tools/policy.ts`) adds `subagent_message`, `subagent_wait_answer` and `subagent_done` to a narrowed `tools:` list; only `deny-tools` takes them out.
