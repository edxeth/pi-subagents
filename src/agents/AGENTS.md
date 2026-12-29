# src/agents/AGENTS.md

- An agent frontmatter field that bounds or isolates a child (`timeout`, `idle-timeout`, `timeout-warn-threshold`, `on-timeout`, `worktree`, `message-to`/`message-from`, `llm-as-a-verifier*`) fails the agent load on a malformed value and never falls back to a default: a typo must not widen what the agent may do.
