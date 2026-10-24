# Pi Subagents

Pi Subagents extends Pi with named child agents, launches them as separate Pi sessions, and routes child lifecycle and results back to the parent session.

## Language

**Parent session**:
The Pi session where the user or model requests delegation. A parent session owns the visible orchestration state and may receive child results.

**Child session**:
A separate Pi session launched for one subagent task. A child session has its own model context, tools, resources, session file, and lifecycle.
_Avoid_: Worker session unless describing implementation internals.

**Agent definition**:
A Markdown file with frontmatter and body that defines a launchable subagent role. Agent definitions provide defaults such as mode, tools, extensions, skills, model, lifecycle, and session behavior.
_Avoid_: Agent config, role file.

**Launch parameter**:
A value supplied by the parent at the moment it calls a subagent tool. Launch parameters may override some agent definition defaults when the agent definition allows that override.
_Avoid_: Runtime config when referring specifically to a parent tool-call field.

**Child launch plan**:
The resolved launch description for one child session, derived from an agent definition, launch parameter, parent session, and runtime environment. It includes child capability, model, working directory, session behavior, lifecycle, and persisted resume facts.
_Avoid_: Resolved config, launch options.

**Child capability**:
A capability available inside the child session, usually a Pi tool, extension tool, custom tool, skill, or extension. Capabilities are narrowed at launch and should not be broader than the agent definition intends.
_Avoid_: Permission unless discussing security policy rather than available Pi affordances.

**Tool allowlist**:
A child capability policy that names the built-in Pi tools the child is allowed to use. In this project, `tools` is an allowlist surface for built-in tools, not a general policy for every extension tool.
_Avoid_: Whitelist.

**Tool denylist**:
A child capability policy that removes specific tool names from the child session after other tool selection has been applied. In this project, `deny-tools` is intended for extra removals such as protocol tools or selected built-in/custom tools.
_Avoid_: Blacklist.

**Protocol tool**:
A pi-subagents extension tool used for child lifecycle or parent-child communication, such as completing a child or launching nested children. Protocol tools are not built-in Pi tools.

**Extension load policy**:
A child capability policy that controls which Pi extensions are loaded into the child session. Loading an extension and enabling a tool exposed by that extension are related but separate decisions.
_Avoid_: Extension tools when referring to extension packages or files as a whole.

**Implied built-in extension**:
A `builtin:<name>` extension spec that pi-subagents adds to a child's `extensions:` list because the child's effective `tools:` value names a tool that the built-in provides by exact name (`codemode`, `tool_search`, an MCP resource tool) or starts an entry with `mcp__`. A `*` pattern never adds one. It applies only to a child launched with `extensions: none` or an allowlist, and it is expanded once at launch and persisted for resume.
_Avoid_: Auto-loaded extension, default extension.

**Session title**:
The human-readable name shown for a child session in Pi session UI. It is distinct from the subagent machine handle used for routing and process tracking.
_Avoid_: Agent name when referring to display text.

**Child session storage**:
The append-only session file and companion records used to seed, resume, and explain a child session. It is distinct from the child session runtime process.
_Avoid_: Session helper when referring to persisted child session facts.

**Child outcome**:
The completed, failed, cancelled, or ping result produced by a child session and routed back to the parent session. It is distinct from live child process state.
_Avoid_: Watch result when referring to parent-visible completion or ping facts.

**Parent checkout**:
The Git working tree that the parent session works in. It may itself be a linked worktree created by another tool.
_Avoid_: Source tree, source repo, main checkout.

**Child worktree**:
A separate Git worktree that pi-subagents creates for one child session, so the child's file changes stay out of the parent checkout. It separates files only; paths outside it, the network, and shared services stay shared.
_Avoid_: Sandbox, isolated repo.

**Launch snapshot**:
The content of the parent checkout, as Git records it when a child worktree is created: committed, staged, unstaged, and untracked files, but not ignored files and not the content of untracked nested repositories. The child worktree starts from it, and the child's changes are measured against it.
_Avoid_: Base commit, HEAD.

**Child branch**:
The Git branch that holds a child worktree's work, from the launch snapshot to the end of the child's latest run. It is what a worktree child hands back to its parent.
_Avoid_: Worktree branch, result branch.

**Rescue branch**:
A branch that pi-subagents creates to save a child's work when the child worktree was no longer on its child branch at capture. It is never handed back as a child branch.

**Integration**:
Applying a child branch's changes, measured from its launch snapshot (or, for the latest run of a resumed child, from the previous capture), to the parent checkout. The parent session, another subagent, or the user integrates; pi-subagents never writes a child's changes into the parent checkout.
_Avoid_: Merge, apply-back.

## Example dialogue

Developer: “Can the reviewer child use `bash`?”
Domain expert: “Only if its agent definition includes `bash` in the `tools` allowlist, or leaves tools as `all`. If `deny-tools` includes `bash`, the denylist removes it again.”

Developer: “Should the child session be called `reviewer`?”
Domain expert: “`reviewer` is the agent definition name. The session title should be a readable label such as `[reviewer agent] API change review`.”

Developer: “Where do we decide which tools, skills, model, and session file the child gets?”
Domain expert: “Those are child launch plan facts. The plan is derived before the child session starts, then projected into CLI args, environment variables, metadata, and roster text.”

Developer: “The worker ran in a child worktree. Is its fix already in my checkout?”
Domain expert: “No. The worker handed back a child branch. Integration is a separate step: the parent applies the branch's changes, measured from the launch snapshot, to the parent checkout.”

Developer: “Does `spawning: false` mean no tools?”
Domain expert: “No. It only denies protocol tools for launching or resuming further subagents. Other child capabilities are controlled by tools, extensions, skills, and deny-tools.”
