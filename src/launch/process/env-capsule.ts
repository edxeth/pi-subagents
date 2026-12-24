import { chmodSync, mkdtempSync, readdirSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { LauncherLinkAddress } from "./launcher-link.ts";

export interface EnvCapsule {
	command: string;
	args: string[];
	cwd?: string;
	parentEnv: Record<string, string>;
	overrides: Record<string, string>;
	paneIdentityKeys: string[];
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

export const ENV_CAPSULE_DIR_PREFIX = "pi-subagent-env-";

const ENV_CAPSULE_FILE_NAME = "capsule.json";

export const DEFAULT_ENV_CAPSULE_MAX_AGE_MS = 60 * 60 * 1000;

const ENV_CAPSULE_ROOT_ENV = "PI_SUBAGENT_ENV_CAPSULE_DIR";

function resolveEnvCapsuleRoot() {
	const redirect = process.env[ENV_CAPSULE_ROOT_ENV]?.trim();

	return redirect || tmpdir();
}

export function sweepStaleEnvCapsules(maxAgeMs = DEFAULT_ENV_CAPSULE_MAX_AGE_MS, dir = tmpdir()) {
	let entries: string[];

	try {
		entries = readdirSync(dir);
	} catch {
		return 0;
	}

	const cutoff = Date.now() - maxAgeMs;
	let removed = 0;

	for (const entry of entries) {
		if (!entry.startsWith(ENV_CAPSULE_DIR_PREFIX)) continue;
		const path = join(dir, entry);

		try {
			const stats = statSync(path);

			if (stats.isDirectory() && stats.mtimeMs < cutoff) {
				rmSync(path, { recursive: true, force: true });
				removed++;
			}
		} catch {}
	}

	return removed;
}

export function disposeEnvCapsule(capsulePath: string) {
	try {
		unlinkSync(capsulePath);
	} catch {}

	const dir = dirname(capsulePath);

	if (!basename(dir).startsWith(ENV_CAPSULE_DIR_PREFIX)) return;

	try {
		rmdirSync(dir);
	} catch {}
}

export function writeEnvCapsule(capsule: EnvCapsule, dir = tmpdir()) {
	const root = dir === tmpdir() ? resolveEnvCapsuleRoot() : dir;
	sweepStaleEnvCapsules(DEFAULT_ENV_CAPSULE_MAX_AGE_MS, root);
	const capsuleDir = mkdtempSync(join(root, ENV_CAPSULE_DIR_PREFIX));
	const capsulePath = join(capsuleDir, ENV_CAPSULE_FILE_NAME);
	writeFileSync(capsulePath, `${JSON.stringify(capsule)}\n`, { mode: 0o600 });
	chmodSync(capsulePath, 0o600);

	return capsulePath;
}
