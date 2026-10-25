import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { shellEscape } from "../mux.ts";
import {
	getInteractiveProcessFile,
	getSpawnedMarkerFile,
	getSpawnFailedMarkerFile,
} from "../session/interactive-process.ts";
import { getPiInvocation } from "./child-command.ts";
import { buildParentEnvSnapshot, PANE_IDENTITY_ENV_PATTERNS, resolveDenyEnvPatterns } from "./child-env.ts";
import { disposeEnvCapsule, type EnvCapsule, writeEnvCapsule } from "./env-capsule.ts";
import { buildInteractiveSentinelShellCommands } from "./interactive-sentinel.ts";
import { buildShellChangeDirectoryPrefix } from "./resume.ts";

export interface InteractiveShellCommandInput {
	cwd?: string;
	/** Raw pi argv (unescaped); the capsule carries it as structured data. */
	piArgs: string[];
	/** Controlled launch overrides: frontmatter `env:` plus PI_* control vars. */
	envOverrides: Record<string, string>;
	/** Agent frontmatter `deny-env` spec; unioned with PI_SUBAGENT_ENV_DENY. */
	denyEnv?: string;
	doneSentinelFile: string;
	/** Derive PI_SUBAGENT_SURFACE from the child pane's ZELLIJ_PANE_ID. */
	deriveZellijPaneSurface?: boolean;
	/**
	 * Ask the launcher to acknowledge the child's start in marker files next to
	 * the done sentinel (`.spawned`, `.spawn-failed`). Only a launch that waits
	 * for them sets this; other capsules carry no marker paths.
	 */
	acknowledgeSpawn?: boolean;
}

export interface InteractiveShellCommand {
	/** The pane command contains control syntax and paths, never private launch data. */
	command: string;
	capsulePath: string;
	/**
	 * Delete the capsule. Call only when the launch failed before the pane's
	 * launcher could consume it; after a successful send the pane owns the file.
	 */
	dispose: () => void;
}

export function getRunChildLauncherPath(): string {
	return join(dirname(fileURLToPath(import.meta.url)), "run-child.mjs");
}

/**
 * Build the single interactive launch command used by initial launch, resume,
 * and timeout wrap-up.
 *
 * The observable pane command carries only the sentinel trap, the cd prefix,
 * and launcher invocation. The pi argv and the environment travel
 * inside the one-shot capsule, which the launcher unlinks before spawning.
 */
export function buildInteractiveShellCommand(input: InteractiveShellCommandInput): InteractiveShellCommand {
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

	if (input.deriveZellijPaneSurface) capsule.deriveZellijPaneSurface = true;

	if (input.acknowledgeSpawn) {
		capsule.spawnedFile = getSpawnedMarkerFile(input.doneSentinelFile);
		capsule.spawnFailedFile = getSpawnFailedMarkerFile(input.doneSentinelFile);
	}

	const capsulePath = writeEnvCapsule(capsule);

	const sentinel = buildInteractiveSentinelShellCommands(input.doneSentinelFile);
	// Compiled Bun apps need runtime mode to execute a script instead of their bundled entrypoint.
	// It is also safe for ordinary Bun, so detection does not depend on the executable name.
	// The flag stays on the launcher: the child environment comes from the capsule written above.
	const runtimePrefix = process.versions.bun ? "env BUN_BE_BUN=1 " : "";
	const launcher = `${runtimePrefix}${shellEscape(process.execPath)} ${shellEscape(getRunChildLauncherPath())} ${shellEscape(capsulePath)}`;

	const command =
		`trap ${shellEscape(sentinel.exitTrap)} EXIT; ` +
		`${buildShellChangeDirectoryPrefix(input.cwd)}${launcher}; ${sentinel.direct}`;

	return { command, capsulePath, dispose: () => disposeEnvCapsule(capsulePath) };
}
