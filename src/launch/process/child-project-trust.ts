import { parseArgs } from "@earendil-works/pi-coding-agent";
import type { ResumeMode } from "../../session/session-files.ts";
import { parseCommandWords } from "./child-command.ts";

export function getFlagsLaunchArgs(flags: string | undefined) {
	if (!flags?.trim()) return [];

	return parseCommandWords(flags);
}

interface ProjectTrustSettings {
	trustProject?: boolean;
	flags?: string;
}

export function getApprovalLaunchArgs(
	settings: Pick<ProjectTrustSettings, "trustProject"> | null | undefined,
	mode: ResumeMode,
) {
	return mode === "interactive" && settings?.trustProject === true ? ["--approve"] : ["--no-approve"];
}

export function childTrustsProject(settings: ProjectTrustSettings | null | undefined, mode: ResumeMode) {
	const launchArgs = [...getApprovalLaunchArgs(settings, mode), ...getFlagsLaunchArgs(settings?.flags)];

	return parseArgs(launchArgs).projectTrustOverride === true;
}
