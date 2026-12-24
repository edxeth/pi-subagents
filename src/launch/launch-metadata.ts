import type { AgentDefaults } from "../agents/definitions.ts";
import { launchMessageRules } from "../messaging/message-rules.ts";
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

function putTruthy<K extends keyof PersistedSubagentLaunchMetadata>(
	metadata: PersistedSubagentLaunchMetadata,
	field: K,
	value: PersistedSubagentLaunchMetadata[K] | undefined,
) {
	if (value) metadata[field] = value;
}

function putDefined<K extends keyof PersistedSubagentLaunchMetadata>(
	metadata: PersistedSubagentLaunchMetadata,
	field: K,
	value: PersistedSubagentLaunchMetadata[K] | undefined,
) {
	if (value !== undefined) metadata[field] = value;
}

function resolveMetadataModelSource(params: SubagentParamsInput, prepared: PreparedSubagentLaunch) {
	if (params.model || params.thinking) return "launch-override";

	if (prepared.agentDefs?.model) return "agent";

	return prepared.effectiveModel ? "parent" : undefined;
}

function putContextWarning(defs: AgentDefaults | null, metadata: PersistedSubagentLaunchMetadata) {
	if (!defs?.contextWarnThreshold) return;

	metadata.contextWarnThreshold = defs.contextWarnThreshold;
	putTruthy(metadata, "contextWarnStep", defs.contextWarnStep);
}

function baseLaunchMetadata(
	prepared: PreparedSubagentLaunch,
	params: SubagentParamsInput,
	mode: ResumeMode,
	sessionMode: SubagentSessionMode,
	boundarySystemPrompt: boolean,
) {
	const defs = prepared.agentDefs;

	const metadata: PersistedSubagentLaunchMetadata = {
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

	return metadata;
}

function putIdentityFields(
	params: SubagentParamsInput,
	prepared: PreparedSubagentLaunch,
	metadata: PersistedSubagentLaunchMetadata,
) {
	putTruthy(metadata, "title", params.title);
	putTruthy(metadata, "sessionTitle", prepared.sessionTitle);
	putTruthy(metadata, "agent", params.agent);
}

function requiredPolicyDecisions(
	prepared: PreparedSubagentLaunch,
	mode: ResumeMode,
	metadata: PersistedSubagentLaunchMetadata,
) {
	if (mode === "background") metadata.autoExit = true;
	else if (prepared.agentAutoExit !== undefined) metadata.autoExit = prepared.agentAutoExit;

	if (prepared.spawnPolicy) {
		metadata.spawnableAgents = prepared.spawnPolicy.spawnableAgents;
		metadata.spawnBudget = prepared.spawnPolicy.childBudget;
	}
}

function putModelIdentityFields(
	params: SubagentParamsInput,
	defs: AgentDefaults | null,
	prepared: PreparedSubagentLaunch,
	metadata: PersistedSubagentLaunchMetadata,
) {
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

function putCapabilityFields(
	prepared: PreparedSubagentLaunch,
	defs: AgentDefaults | null,
	metadata: PersistedSubagentLaunchMetadata,
	systemPrompt?: string,
) {
	putTruthy(metadata, "tools", prepared.effectiveTools);
	putTruthy(metadata, "skills", prepared.effectiveSkills);
	putTruthy(metadata, "injectSkills", prepared.effectiveInjectSkills);
	putDefined(metadata, "extensions", prepared.effectiveExtensions);
	putTruthy(metadata, "systemPromptMode", defs?.systemPromptMode);
	putTruthy(metadata, "systemPrompt", systemPrompt);
	putTruthy(metadata, "taskExpansion", defs?.taskExpansion);
}

function putLifecycleFields(defs: AgentDefaults | null, metadata: PersistedSubagentLaunchMetadata) {
	putTruthy(metadata, "timeout", defs?.timeout);
	putTruthy(metadata, "idleTimeout", defs?.idleTimeout);
	putDefined(metadata, "idleAlert", defs?.idleAlert);
	putTruthy(metadata, "replyDeadline", defs?.replyDeadline);
	putTruthy(metadata, "timeoutWarnThreshold", defs?.timeoutWarnThreshold);
	putTruthy(metadata, "onTimeout", defs?.onTimeout);
	putContextWarning(defs, metadata);
}

function putPlacementAndPassthroughFields(
	placement: Pick<PersistedSubagentLaunchMetadata, "herdrPlacementPolicy"> | undefined,
	defs: AgentDefaults | null,
	metadata: PersistedSubagentLaunchMetadata,
) {
	putTruthy(metadata, "herdrPlacementPolicy", placement?.herdrPlacementPolicy);
	putTruthy(metadata, "flags", defs?.flags);
	putTruthy(metadata, "env", defs?.env);
	putTruthy(metadata, "denyEnv", defs?.denyEnv);
}

export function buildPersistedSubagentLaunchMetadata(
	prepared: PreparedSubagentLaunch,
	params: SubagentParamsInput,
	mode: ResumeMode,
	sessionMode: SubagentSessionMode,
	boundarySystemPrompt: boolean,
	systemPrompt?: string,
	placement?: Pick<PersistedSubagentLaunchMetadata, "herdrPlacementPolicy">,
	worktree?: PersistedWorktreeLaunchMetadata,
) {
	const defs = prepared.agentDefs;
	const metadata = baseLaunchMetadata(prepared, params, mode, sessionMode, boundarySystemPrompt);

	putIdentityFields(params, prepared, metadata);
	requiredPolicyDecisions(prepared, mode, metadata);
	putModelIdentityFields(params, defs, prepared, metadata);
	putCapabilityFields(prepared, defs, metadata, systemPrompt);
	putLifecycleFields(defs, metadata);
	putPlacementAndPassthroughFields(placement, defs, metadata);
	putTruthy(metadata, "worktree", worktree);
	Object.assign(metadata, launchMessageRules(defs));

	return metadata;
}
