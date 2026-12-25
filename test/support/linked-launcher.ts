import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type EnvCapsule, writeEnvCapsule } from "../../src/launch/process/env-capsule.ts";
import type { LauncherLinkAddress } from "../../src/launch/process/launcher-link.ts";
import { createTestDir, waitUntil } from "./fixture-kit.ts";

const LAUNCHER_PATH = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"src",
	"launch",
	"process",
	"run-child.mjs",
);

export interface LinkedLauncher {
	launcher: ChildProcess;
	exited: Promise<void>;
	childPidFile: string;
}

export function startLinkedLauncher(link: LauncherLinkAddress | undefined, childScript: string) {
	const root = createTestDir();
	const childPidFile = join(root, "child.pid");

	const capsule: EnvCapsule = {
		command: process.execPath,
		args: [
			"-e",
			`require("node:fs").writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid)); ${childScript}`,
		],
		parentEnv: {},
		overrides: {},
		paneIdentityKeys: [],
		stdinIgnore: true,
	};

	if (link) capsule.link = link;
	const capsulePath = writeEnvCapsule(capsule, createTestDir());

	const launcher = spawn(process.execPath, [LAUNCHER_PATH, capsulePath], {
		env: { PATH: process.env.PATH ?? "/usr/bin" },
		stdio: "ignore",
	});

	const exited = new Promise<void>((resolve) => launcher.once("exit", () => resolve()));

	return { launcher, exited, childPidFile } satisfies LinkedLauncher;
}

export async function readChildPid(launched: LinkedLauncher) {
	await waitUntil(
		() => existsSync(launched.childPidFile) && readFileSync(launched.childPidFile, "utf8") !== "",
		"the launched child's pid file",
		10_000,
	);

	return Number(readFileSync(launched.childPidFile, "utf8"));
}

export const RUN_UNTIL_KILLED = "setInterval(() => {}, 1000);";
