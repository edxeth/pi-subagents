import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { shellEscape } from "../../mux.ts";
import {
	getInteractiveProcessFile,
	getSpawnedMarkerFile,
	getSpawnFailedMarkerFile,
} from "../../session/interactive-process.ts";
import { getPiInvocation } from "./child-command.ts";
import { buildParentEnvSnapshot, PANE_IDENTITY_ENV_PATTERNS, resolveDenyEnvPatterns } from "./child-env.ts";
import { disposeEnvCapsule, type EnvCapsule, writeEnvCapsule } from "./env-capsule.ts";
import { buildInteractiveSentinelShellCommands } from "./interactive-sentinel.ts";
import { forgetLauncherLink, openLauncherLink } from "./launcher-link.ts";
import { buildShellChangeDirectoryPrefix } from "../../resume/resume.ts";

export interface InteractiveShellCommandInput {
	cwd?: string;
	piArgs: string[];
	envOverrides: Record<string, string>;
	denyEnv?: string;
	doneSentinelFile: string;
	acknowledgeSpawn?: boolean;
}

interface InteractiveShellCommand {
	command: string;
	capsulePath: string;
	dispose: () => void;
}

export function getRunChildLauncherPath() {
	return join(dirname(fileURLToPath(import.meta.url)), "run-child.mjs");
}

export function buildInteractiveShellCommand(input: InteractiveShellCommandInput) {
	const invocation = getPiInvocation(input.piArgs);

	const capsule: EnvCapsule = {
		command: invocation.command,
		args: invocation.args,
		parentEnv: buildParentEnvSnapshot(process.env, resolveDenyEnvPatterns(input.denyEnv)),
		overrides: input.envOverrides,
		paneIdentityKeys: [...PANE_IDENTITY_ENV_PATTERNS],
		processIdFile: getInteractiveProcessFile(input.doneSentinelFile),
	};

	if (input.cwd) capsule.cwd = input.cwd;

	if (input.acknowledgeSpawn) {
		capsule.spawnedFile = getSpawnedMarkerFile(input.doneSentinelFile);
		capsule.spawnFailedFile = getSpawnFailedMarkerFile(input.doneSentinelFile);
	}

	const link = openLauncherLink(input.doneSentinelFile);

	if (link) capsule.link = link;

	let capsulePath: string;

	try {
		capsulePath = writeEnvCapsule(capsule);
	} catch (error) {
		forgetLauncherLink(input.doneSentinelFile);
		throw error;
	}

	const sentinel = buildInteractiveSentinelShellCommands(input.doneSentinelFile);
	const bunRuntimeModePrefix = process.versions.bun ? "env BUN_BE_BUN=1 " : "";
	const launcher = `${bunRuntimeModePrefix}${shellEscape(process.execPath)} ${shellEscape(getRunChildLauncherPath())} ${shellEscape(capsulePath)}`;

	const command =
		`trap ${shellEscape(sentinel.exitTrap)} EXIT; ` +
		`${buildShellChangeDirectoryPrefix(input.cwd)}${launcher}; ${sentinel.direct}`;

	const dispose = () => {
		forgetLauncherLink(input.doneSentinelFile);
		disposeEnvCapsule(capsulePath);
	};

	return { command, capsulePath, dispose } satisfies InteractiveShellCommand;
}
