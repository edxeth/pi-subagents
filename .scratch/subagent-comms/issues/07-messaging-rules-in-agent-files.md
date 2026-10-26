# 07: Messaging rules in agent files

**What to build:** Agent files declare whom they may message (`message-to`) and who may message them (`message-from`) with the full selector grammar: `all`, `none`, `parent`, `children`, `siblings`, `ancestors`, `descendants`, `root`, an agent name, `relation:agent`, and `-` exclusions. A message passes only when both sides allow it; defaults are `parent, children`. The rules a child launched with persist for resume. The tool description states the agent's reach, and an agent with `message-to: none` gets no tool. Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 03 (Parent messages a running child)

**Status:** ready-for-agent

- [x] One shared evaluator implements the ADR truth table; sender and receiver both use it. (`ruleMatches` and `refusingRule` in `src/runtime/message-rules.ts`; the tool calls `sendingRuleRefusal`, the receiver calls `ruleMatches`; test/runtime/message-rules.test.ts pins both ADR tables.)
- [x] The agent load fails on: an unknown selector keyword, an unknown agent name (checked against the effective catalog), an agent whose name equals a keyword, an unknown frontmatter key starting with `message` or `observ`, an empty value, `none` mixed with other selectors. (test/agents/message-rule-fields.test.ts; red run in validation/07/red-agent-load.txt. Names of disabled agent files count as known.)
- [x] A list of only exclusions narrows the defaults. (ADR rows `-children`, `-parent, -children`; the enumeration checks every exclusion-only list against the default.)
- [x] Exhaustive enumeration over a fixed 7-member, 3-agent fixture tree against a brute-force oracle, plus round-trip, order-independence and monotonicity checks; a deliberate mutation (OR instead of AND between the two sides) fails the tests and is reverted. The handoff states that the repository has no property-testing library. (test/runtime/message-rules-enumeration.test.ts; red output validation/07/mutation-or-instead-of-and.txt.)
- [x] Selectors beyond `parent` and `children` parse and validate now and match no member until ticket 12. (Read as the brief states it: every selector is evaluated against the only members a runtime knows today, its parent and its direct children; siblings, grandchildren and any unknown sender match nothing. So `all`, `ancestors`, `descendants`, `root` and agent names can match the parent or a child, which the top level's own `all` needs to reach its children.)
- [x] The README frontmatter reference documents both fields with examples. (Plus the "Message rules" section under "Messaging a running child", which explains the reach line.)
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.
