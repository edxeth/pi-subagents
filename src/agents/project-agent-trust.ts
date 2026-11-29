import { getAgentDir, parseArgs, ProjectTrustStore } from "@earendil-works/pi-coding-agent";

export interface ProjectTrustSource {
	cwd: string;
	isProjectTrusted?: () => boolean;
}

function parentReportsTrust(source: ProjectTrustSource) {
	if (!source.isProjectTrusted) return false;

	try {
		return source.isProjectTrusted();
	} catch {
		return false;
	}
}

function withoutAgentDirArg(args: readonly string[]) {
	const rest: string[] = [];

	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--") return [...rest, ...args.slice(i)];

		if (args[i] === "--agent-dir") i++;
		else rest.push(args[i]);
	}

	return rest;
}

// WARNING: mirrors Pi's main(): it strips --agent-dir <dir> before parseArgs, so a dir named --approve is no approval.
function cliTrustOverride(cliArgs: readonly string[]) {
	return parseArgs(withoutAgentDirArg(cliArgs)).projectTrustOverride;
}

function savedTrust(cwd: string) {
	try {
		return new ProjectTrustStore(getAgentDir()).get(cwd);
	} catch {
		return null;
	}
}

// WARNING: Pi's runtime trust also covers vacuous and session-only trust, which leave no evidence; only --approve or a saved trust.json decision counts.
export function trustedAgentProjectCwd(
	source: ProjectTrustSource | undefined,
	cliArgs: readonly string[] = process.argv.slice(2),
) {
	if (!source || !parentReportsTrust(source)) return null;
	const override = cliTrustOverride(cliArgs);
	const decided = override ?? savedTrust(source.cwd);

	return decided === true ? source.cwd : null;
}
