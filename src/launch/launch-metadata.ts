import type { AgentDefaults } from "../agents/definitions.ts";
import { launchMessageRules } from "../runtime/message-rules.ts";
import {
	type PersistedSubagentLaunchMetadata,
	type PersistedWorktreeLaunchMetadata,
	type ResumeMode,
	type SubagentSessionMode,
} from "../session/session-files.ts";
import type { SubagentParamsInput } from "../types.ts";
import {
	resolveSubagentNoContextFiles,
	resolveSubagentNoSession,
	resolveSubagentParentClosePolicy,
	resolveSubagentReportContextUsage,
} from "./policy.ts";
import type { PreparedSubagentLaunch } from "./prep.ts";

/**
 * Assign an optional field only when a truthy value was decided. Readers see
 * omitted fields, never empty ones.
 */
function putTruthy<K extends keyof PersistedSubagentLaunchMetadata>(
	metadata: PersistedSubagentLaunchMetadata,
	field: K,
	value: PersistedSubagentLaunchMetadata[K] | undefined,
): void {
	if (value) metadata[field] = value;
}

/** Assign an optional field whenever it was decided, including explicit empty values. */
function putDefined<K extends keyof PersistedSubagentLaunchMetadata>(
	metadata: PersistedSubagentLaunchMetadata,
	field: K,
	value: PersistedSubagentLaunchMetadata[K] | undefined,
): void {
	if (value !== undefined) metadata[field] = value;
}

/** Where the effective model came from: an explicit launch override, the agent definition, or the parent. */
function resolveMetadataModelSource(
	params: SubagentParamsInput,
	prepared: PreparedSubagentLaunch,
): PersistedSubagentLaunchMetadata["modelSource"] {
	if (params.model || params.thinking) return "launch-override";

	if (prepared.agentDefs?.model) return "agent";

	return prepared.effectiveModel ? "parent" : undefined;
}

/** The context warning threshold and its step, which is only written alongside its threshold. */
function putContextWarning(defs: AgentDefaults | null, metadata: PersistedSubagentLaunchMetadata): void {
	if (!defs?.contextWarnThreshold) return;

	metadata.contextWarnThreshold = defs.contextWarnThreshold;
	putTruthy(metadata, "contextWarnStep", defs.contextWarnStep);
}

/** The always-present launch facts, decided unconditionally at launch time. */
function baseLaunchMetadata(
	prepared: PreparedSubagentLaunch,
	params: SubagentParamsInput,
	mode: ResumeMode,
	sessionMode: SubagentSessionMode,
	boundarySystemPrompt: boolean,
): PersistedSubagentLaunchMetadata {
	const defs = prepared.agentDefs;

	return {
		version: 1,
		timestamp: new Date().toISOString(),
		name: params.name,
		mode,
		sessionMode,
		parentClosePolicy: resolveSubagentParentClosePolicy(defs),
		reportContextUsage: resolveSubagentReportContextUsage(defs),
		async: params.async !== false,
		allowModelOverride: prepared.agentDefs?.allowModelOverride !== false,
		denyTools: [...prepared.denySet],
		noContextFiles: resolveSubagentNoContextFiles(defs),
		inheritAppendSystem: defs?.inheritAppendSystem === true,
		noSession: resolveSubagentNoSession(defs),
		trustProject: defs?.trustProject === true,
		agentConfigDir: prepared.runtimePaths.effectiveAgentConfigDir,
		cwd: prepared.runtimePaths.targetCwdForSession,
		boundarySystemPrompt,
	};
}

/** The child's naming identity in the parent's surface. */
function putIdentityFields(
	params: SubagentParamsInput,
	prepared: PreparedSubagentLaunch,
	metadata: PersistedSubagentLaunchMetadata,
): void {
	putTruthy(metadata, "title", params.title);
	putTruthy(metadata, "sessionTitle", prepared.sessionTitle);
	putTruthy(metadata, "agent", params.agent);
}

/** Required policy decisions: the auto-exit rule and the child's spawn grant numbers. */
function requiredPolicyDecisions(
	prepared: PreparedSubagentLaunch,
	mode: ResumeMode,
	metadata: PersistedSubagentLaunchMetadata,
): void {
	if (mode === "background") metadata.autoExit = true;
	else if (prepared.agentAutoExit !== undefined) metadata.autoExit = prepared.agentAutoExit;

	if (prepared.spawnPolicy) {
		metadata.spawnableAgents = prepared.spawnPolicy.spawnableAgents;
		metadata.spawnBudget = prepared.spawnPolicy.childBudget;
	}
}

/** Model identity: what the child runs, where the decision came from, and what was requested. */
function putModelIdentityFields(
	params: SubagentParamsInput,
	defs: AgentDefaults | null,
	prepared: PreparedSubagentLaunch,
	metadata: PersistedSubagentLaunchMetadata,
): void {
	putTruthy(metadata, "model", prepared.effectiveModel);
	putTruthy(metadata, "thinking", prepared.effectiveThinking);
	putTruthy(metadata, "modelRef", prepared.effectiveModelRef);
	putTruthy(metadata, "definitionModel", defs?.model);
	putTruthy(metadata, "definitionThinking", defs?.thinking);
	putTruthy(metadata, "allowedModels", defs?.allowedModels);
	putTruthy(metadata, "modelSource", resolveMetadataModelSource(params, prepared));
	putTruthy(metadata, "requestedModelOverride", params.model);
	putTruthy(metadata, "requestedThinkingOverride", params.thinking);
}

/** Capability surface: tools, skills, extensions and prompt inheritance. */
function putCapabilityFields(
	prepared: PreparedSubagentLaunch,
	defs: AgentDefaults | null,
	metadata: PersistedSubagentLaunchMetadata,
	systemPrompt?: string,
): void {
	putTruthy(metadata, "tools", prepared.effectiveTools);
	putTruthy(metadata, "skills", prepared.effectiveSkills);
	putTruthy(metadata, "injectSkills", prepared.effectiveInjectSkills);
	putDefined(metadata, "extensions", prepared.effectiveExtensions);
	putTruthy(metadata, "systemPromptMode", defs?.systemPromptMode);
	putTruthy(metadata, "systemPrompt", systemPrompt);
	putTruthy(metadata, "taskExpansion", defs?.taskExpansion);
}

/** Lifecycle and timeout budgets the watcher and wrap-up paths restore. */
function putLifecycleFields(defs: AgentDefaults | null, metadata: PersistedSubagentLaunchMetadata): void {
	putTruthy(metadata, "timeout", defs?.timeout);
	putTruthy(metadata, "idleTimeout", defs?.idleTimeout);
	putTruthy(metadata, "replyDeadline", defs?.replyDeadline);
	putTruthy(metadata, "timeoutWarnThreshold", defs?.timeoutWarnThreshold);
	putTruthy(metadata, "onTimeout", defs?.onTimeout);
	putContextWarning(defs, metadata);
}

/** Pane placement decisions plus the passthrough frontmatter blocks a resume replays verbatim. */
function putPlacementAndPassthroughFields(
	placement:
		| Pick<
				PersistedSubagentLaunchMetadata,
				"herdrPlacementPolicy" | "zellijPlacementPolicy" | "zellijPlacementGroupKey"
		  >
		| undefined,
	defs: AgentDefaults | null,
	metadata: PersistedSubagentLaunchMetadata,
): void {
	putTruthy(metadata, "herdrPlacementPolicy", placement?.herdrPlacementPolicy);
	putTruthy(metadata, "zellijPlacementPolicy", placement?.zellijPlacementPolicy);
	putTruthy(metadata, "zellijPlacementGroupKey", placement?.zellijPlacementGroupKey);
	putTruthy(metadata, "flags", defs?.flags);
	putTruthy(metadata, "env", defs?.env);
	putTruthy(metadata, "denyEnv", defs?.denyEnv);
}

/**
 * Persist the launch decision so resume, wrap-up, and metadata readers can
 * rebuild the same child without re-resolving it. Optional fields are omitted,
 * never written as undefined, so readers see exactly the facts that were
 * decided at launch.
 */
export function buildPersistedSubagentLaunchMetadata(
	prepared: PreparedSubagentLaunch,
	params: SubagentParamsInput,
	mode: ResumeMode,
	sessionMode: SubagentSessionMode,
	boundarySystemPrompt: boolean,
	systemPrompt?: string,
	placement?: Pick<
		PersistedSubagentLaunchMetadata,
		"herdrPlacementPolicy" | "zellijPlacementPolicy" | "zellijPlacementGroupKey"
	>,
	worktree?: PersistedWorktreeLaunchMetadata,
): PersistedSubagentLaunchMetadata {
	const defs = prepared.agentDefs;
	const metadata = baseLaunchMetadata(prepared, params, mode, sessionMode, boundarySystemPrompt);

	putIdentityFields(params, prepared, metadata);
	requiredPolicyDecisions(prepared, mode, metadata);
	putModelIdentityFields(params, defs, prepared, metadata);
	putCapabilityFields(prepared, defs, metadata, systemPrompt);
	putLifecycleFields(defs, metadata);
	putPlacementAndPassthroughFields(placement, defs, metadata);
	putTruthy(metadata, "worktree", worktree);
	// The rules the child launched with hold for every resume, even after its agent file changes.
	Object.assign(metadata, launchMessageRules(defs));

	return metadata;
}
