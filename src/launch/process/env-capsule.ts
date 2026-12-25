import { mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { LauncherLinkAddress } from "../../process/launcher-link.ts";
import type { LaunchFiles } from "./spawn-acknowledgement.ts";
import { traceSubagentLaunch } from "../../trace.ts";

// WARNING: run-child.mjs is read from disk at each launch, also by a parent that still runs older code: only add fields.
export interface EnvCapsule {
	command: string;
	args: string[];
	cwd?: string;
	parentEnv: Record<string, string>;
	overrides: Record<string, string>;
	paneIdentityKeys: readonly string[];
	processIdFile?: string;
	spawnedFile?: string;
	spawnFailedFile?: string;
	stdinText?: string;
	stdinIgnore?: boolean;
	forwardSignals?: boolean;
	startGateFile?: string;
	startGateTimeoutMs?: number;
	link?: LauncherLinkAddress;
}

const CAPSULE_FOLDER_PREFIX = "pi-subagent-env-";

const CAPSULE_FILE_NAME = "capsule.json";

const CAPSULE_MAX_AGE_MS = 60 * 60 * 1000;

const CAPSULE_ROOT_ENV = "PI_SUBAGENT_ENV_CAPSULE_DIR";

function traceCapsuleFailure(event: string, path: string, reason: string) {
	traceSubagentLaunch(event, { path, error: reason });
}

function sweepStaleCapsuleFolders(root: string) {
	let entries: string[];

	try {
		entries = readdirSync(root);
	} catch (error) {
		traceCapsuleFailure("env-capsule.sweep-failed", root, error instanceof Error ? error.message : String(error));

		return;
	}

	const cutoff = Date.now() - CAPSULE_MAX_AGE_MS;

	for (const entry of entries) {
		if (!entry.startsWith(CAPSULE_FOLDER_PREFIX)) continue;
		const path = join(root, entry);

		try {
			const stats = statSync(path);

			if (stats.isDirectory() && stats.mtimeMs < cutoff) rmSync(path, { recursive: true, force: true });
		} catch (error) {
			traceCapsuleFailure("env-capsule.sweep-failed", path, error instanceof Error ? error.message : String(error));
		}
	}
}

export function createCapsuleFolder() {
	const root = process.env[CAPSULE_ROOT_ENV]?.trim() || tmpdir();
	sweepStaleCapsuleFolders(root);

	return mkdtempSync(join(root, CAPSULE_FOLDER_PREFIX));
}

export function removeCapsuleFolder(folder: string) {
	try {
		rmSync(folder, { recursive: true, force: true });
	} catch (error) {
		traceCapsuleFailure("env-capsule.remove-failed", folder, error instanceof Error ? error.message : String(error));
	}
}

export function writeEnvCapsule(capsule: EnvCapsule, folder = createCapsuleFolder()) {
	const capsulePath = join(folder, CAPSULE_FILE_NAME);

	try {
		writeFileSync(capsulePath, `${JSON.stringify(capsule)}\n`, { mode: 0o600 });
	} catch (error) {
		removeCapsuleFolder(folder);
		throw error;
	}

	return capsulePath;
}

export function disposeEnvCapsule(capsulePath: string) {
	removeCapsuleFolder(dirname(capsulePath));
}

export type CapsuleWithdrawal = { withdrawn: false } | { withdrawn: true; leftover: string | undefined };

export function withdrawEnvCapsule(capsulePath: string, files: Pick<LaunchFiles, "remove">) {
	const withdrawn = `${capsulePath}.withdrawn`;

	try {
		renameSync(capsulePath, withdrawn);
	} catch {
		return { withdrawn: false } satisfies CapsuleWithdrawal;
	}

	try {
		files.remove(withdrawn);
	} catch (error) {
		return {
			withdrawn: true,
			leftover: `removing the withdrawn launch capsule ${withdrawn} also failed: ${error instanceof Error ? error.message : String(error)}`,
		} satisfies CapsuleWithdrawal;
	}

	return { withdrawn: true, leftover: undefined } satisfies CapsuleWithdrawal;
}
