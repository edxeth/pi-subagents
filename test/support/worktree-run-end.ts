import { once } from "node:events";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/process/background.ts";
import { type InteractiveLaunchRuntime, launchInteractiveSubagent } from "../../src/launch/process/interactive.ts";
import type { LaunchRuntime } from "../../src/launch/process/running-record.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { type WorktreeRecord, writeRecord } from "../../src/worktree/record.ts";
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

export const RECORD_HOLDING_RUNTIME: LaunchRuntime = {
	getContextWindow: () => undefined,
	writeWorktreeRecord: (folder, record) => heldWrite(folder, record),
};

export function launchBackground(fixture: Fixture) {
	return launchBackgroundSubagentWithRuntime(
		params("writer"),
		launchContext(fixture.repo, fixture.parentSession),
		RECORD_HOLDING_RUNTIME,
	);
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

interface RecordHold {
	state: string;
	reached: Deferred<undefined>;
	outcome: Deferred<Error | undefined>;
}

const recordHolds = new Map<string, Set<RecordHold>>();

async function heldWrite(folder: string, record: WorktreeRecord) {
	const hold = [...(recordHolds.get(folder) ?? [])].find((candidate) => candidate.state === record.state);

	if (hold) {
		hold.reached.resolve(undefined);
		const error = await hold.outcome.promise;

		if (error) throw error;
	}

	return writeRecord(folder, record);
}

interface HeldRecordWrite {
	reached: Promise<void>;
	release(error?: Error): void;
	restore(): void;
}

export function holdRecordWrite(recordsFolder: string, state: string) {
	const hold: RecordHold = { state, reached: deferred<undefined>(), outcome: deferred<Error | undefined>() };
	const holds = recordHolds.get(recordsFolder) ?? new Set();
	recordHolds.set(recordsFolder, holds);
	holds.add(hold);

	const held: HeldRecordWrite = {
		reached: hold.reached.promise,
		release: (error) => hold.outcome.resolve(error),
		restore: () => {
			hold.outcome.resolve(undefined);
			holds.delete(hold);

			if (holds.size === 0) recordHolds.delete(recordsFolder);
		},
	};

	return held;
}
