# 15: PI_SUBAGENT_WORKTREE values other than 1

Label: needs-triage
Status: open
Blocked by: none

## Context

Ticket 14 made a bad `worktree` frontmatter value fail to load, because a typo must not turn isolation off. `PI_SUBAGENT_WORKTREE` still treats every value other than `1` as off (README "Environment variables"), so `PI_SUBAGENT_WORKTREE=true` silently runs every agent without a worktree. The roster already shows env-driven errors inline for `PI_SUBAGENT_LLM_VERIFIER_CANDIDATES` (`renderVerifiedFanOutLine` in `src/agents/agent-list.ts`).

## Question

Should a value other than `1`, `0`, or empty fail launches and show in the roster, as the verifier candidate count does?
