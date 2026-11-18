import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/background.ts";
import { type InteractiveLaunchRuntime, launchInteractiveSubagent } from "../../src/launch/interactive.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { assert, createTestDir, writeExecutable } from "./index.ts";
import { type Fixture, launchContext, params, projectAgents, startFixture, writeAgent } from "./worktree-launch.ts";

export const CHANGE_FILES = "printf 'changed\\n' > top.txt\nprintf 'new\\n' > added.txt";

export function useFakePi(body: string) {
	process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(createTestDir(), "fake-pi", `#!/bin/sh\n${body}\n`);
}

export function startWriter(mode: "background" | "interactive", extra = "") {
	const fixture = startFixture();

	writeAgent(projectAgents(fixture), "writer", `mode: ${mode}\nauto-exit: true\nworktree: true${extra}`);

	return fixture;
}

export function launchBackground(fixture: Fixture) {
	return launchBackgroundSubagentWithRuntime(params("writer"), launchContext(fixture.repo, fixture.parentSession), {
		getContextWindow: () => undefined,
	});
}

export function launchInteractive(fixture: Fixture) {
	const runtime: InteractiveLaunchRuntime = { getContextWindow: () => undefined, getShellReadyDelayMs: () => 0 };

	return launchInteractiveSubagent(params("writer"), launchContext(fixture.repo, fixture.parentSession), runtime);
}

export function worktreeOf(running: RunningSubagent) {
	assert.ok(running.worktree, "a worktree child keeps its worktree while it runs");

	return running.worktree;
}

export async function childExited(running: RunningSubagent) {
	const child = running.childProcess;

	assert.ok(child, "a background launch spawns a child");

	if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
}

export function exitedResult(running: RunningSubagent, overrides: Partial<SubagentResult> = {}) {
	return { name: running.name, task: running.task, summary: "Done.", exitCode: 0, elapsed: 1, ...overrides };
}

export function runEndNote(result: SubagentResult | undefined) {
	const note = result?.worktreeRunEnd?.note;

	assert.ok(note !== undefined, `the run end reports on the worktree: ${JSON.stringify(result)}`);

	return note;
}

interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
}

export function deferred<T>() {
	const settlers: Array<(value: T) => void> = [];

	const promise = new Promise<T>((settle) => {
		settlers.push(settle);
	});

	const held: Deferred<T> = {
		promise,
		resolve: (value) => {
			for (const settle of settlers) settle(value);
		},
	};

	return held;
}

interface RenameHost {
	rename: (from: string, to: string) => Promise<void>;
}

const fsPromises: RenameHost = createRequire(import.meta.url)("node:fs/promises");

interface HeldRecordWrite {
	reached: Promise<void>;
	release(error?: Error): void;
	restore(): void;
}

export function holdRecordWrite(recordsFolder: string, state: string) {
	const original = fsPromises.rename;
	const reached = deferred<undefined>();
	const outcome = deferred<Error | undefined>();
	const target = join(recordsFolder, "record.json");

	fsPromises.rename = async (from, to) => {
		if (to === target && readFileSync(from, "utf8").includes(`"state": "${state}"`)) {
			reached.resolve(undefined);
			const error = await outcome.promise;

			if (error) throw error;
		}

		return original(from, to);
	};

	syncBuiltinESMExports();

	const held: HeldRecordWrite = {
		reached: reached.promise,
		release: (error) => outcome.resolve(error),
		restore: () => {
			outcome.resolve(undefined);
			fsPromises.rename = original;
			syncBuiltinESMExports();
		},
	};

	return held;
}
