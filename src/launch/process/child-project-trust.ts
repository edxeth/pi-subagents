import { parseArgs } from "@earendil-works/pi-coding-agent";
import type { AgentDefaults } from "../../agents/definitions.ts";
import type { PersistedSubagentLaunchMetadata, ResumeMode } from "../../session/session-files.ts";
import { parseCommandWords } from "./child-command.ts";

export function getFlagsLaunchArgs(flags: string | undefined) {
	if (!flags?.trim()) return [];

	return parseCommandWords(flags);
}

export function getApprovalLaunchArgs(
	agentDefs: Pick<AgentDefaults, "trustProject"> | null | undefined,
	mode: ResumeMode,
) {
	if (mode === "background") return ["--no-approve"];

	return agentDefs?.trustProject === true ? ["--approve"] : ["--no-approve"];
}

export function getPersistedApprovalLaunchArgs(
	metadata: Pick<PersistedSubagentLaunchMetadata, "trustProject"> | undefined,
	mode: ResumeMode,
) {
	if (mode === "background") return ["--no-approve"];

	return metadata?.trustProject === true ? ["--approve"] : ["--no-approve"];
}

function trustsProject(launchArgs: string[]) {
	return parseArgs(launchArgs).projectTrustOverride === true;
}

export function childTrustsProject(
	agentDefs: Pick<AgentDefaults, "trustProject" | "flags"> | null | undefined,
	mode: ResumeMode,
) {
	return trustsProject([...getApprovalLaunchArgs(agentDefs, mode), ...getFlagsLaunchArgs(agentDefs?.flags)]);
}

export function persistedChildTrustsProject(
	metadata: Pick<PersistedSubagentLaunchMetadata, "trustProject" | "flags">,
	mode: ResumeMode,
) {
	return trustsProject([...getPersistedApprovalLaunchArgs(metadata, mode), ...getFlagsLaunchArgs(metadata.flags)]);
}
