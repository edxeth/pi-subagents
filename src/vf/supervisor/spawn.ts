import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { join } from "node:path";
import { parseCommandWords } from "../../launch/process/child-command.ts";

class SupervisorRuntimeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SupervisorRuntimeError";
	}
}

const SUPERVISOR_RUNTIME_ENV = "PI_SUBAGENT_SUPERVISOR_RUNTIME";

interface SupervisorRuntime {
	command: string;
	preArgs: string[];
	label: string;
}

export function resolveSupervisorRuntime(execPath: string = process.execPath) {
	const override = process.env[SUPERVISOR_RUNTIME_ENV]?.trim();

	if (override) return runtimeFromOverride(override);

	return genericRuntimeFor(execPath) ?? bundledRuntime(execPath);
}

function runtimeFromOverride(override: string) {
	const parts = parseCommandWords(override);

	if (parts.length === 0) {
		throw new SupervisorRuntimeError(`${SUPERVISOR_RUNTIME_ENV} did not contain a command.`);
	}

	return { command: parts[0], preArgs: parts.slice(1), label: parts[0] } satisfies SupervisorRuntime;
}

function genericRuntimeFor(execPath: string) {
	const execName = basename(execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);

	if (!isGenericRuntime) return null;

	return { command: execPath, preArgs: [], label: execName.replace(/\.exe$/, "") } satisfies SupervisorRuntime | null;
}

function bundledRuntime(execPath: string) {
	const bun = findOnPath("bun");

	if (bun) return { command: bun, preArgs: [], label: "bun" } satisfies SupervisorRuntime;

	const node = findOnPath("node");

	if (node && nodeSupportsTypeStripping(node)) {
		return { command: node, preArgs: [], label: "node" } satisfies SupervisorRuntime;
	}

	throw new SupervisorRuntimeError(
		`Cannot find a runtime for the detached supervisor. pi runs as a bundled binary (${execPath}), ` +
			"and neither a usable bun nor node >= 23 was found on PATH. " +
			`Fix: install bun, upgrade node to >= 23, or set ${SUPERVISOR_RUNTIME_ENV} to a command that runs a .ts file ` +
			'(e.g. "bun" or "node --experimental-strip-types").',
	);
}

function findOnPath(binary: string) {
	for (const dir of (process.env.PATH ?? "").split(":")) {
		if (!dir) continue;

		for (const name of [binary, `${binary}.exe`]) {
			const candidate = join(dir, name);

			if (existsSync(candidate)) return candidate;
		}
	}

	return null;
}

function nodeSupportsTypeStripping(nodePath: string) {
	try {
		const result = spawnSync(nodePath, ["--version"], { encoding: "utf8", timeout: 5000 });
		const match = result.stdout?.match(/v(\d+)\.(\d+)/);

		if (!match) return false;
		const major = Number(match[1]);
		const minor = Number(match[2]);

		return major > 23 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);
	} catch {
		return false;
	}
}
