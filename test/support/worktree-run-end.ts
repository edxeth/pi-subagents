import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/background.ts";
import { type InteractiveLaunchRuntime, launchInteractiveSubagent } from "../../src/launch/interactive.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { assert, createTestDir, writeExecutable } from "./index.ts";
import { type Fixture, launchContext, params, projectAgents, startFixture, writeAgent } from "./worktree-launch.ts";

/** Fixtures for the run-end suites of worktree children (`test/runtime/worktree-*.test.ts`). */

/** The child writes these files in its worktree: one tracked file changed, one untracked file added. */
export const CHANGE_FILES = "printf 'changed\\n' > top.txt\nprintf 'new\\n' > added.txt";

/** A fake pi that runs `body` in its cwd (the child worktree) and exits. */
export function useFakePi(body: string): void {
	process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(createTestDir(), "fake-pi", `#!/bin/sh\n${body}\n`);
}

/** A fixture with the worktree agent `writer`; `extra` adds frontmatter lines. */
export function startWriter(mode: "background" | "interactive", extra = ""): Fixture {
	const fixture = startFixture();

	writeAgent(projectAgents(fixture), "writer", `mode: ${mode}\nauto-exit: true\nworktree: true${extra}`);

	return fixture;
}

/** Launch `writer` as a background child without registering it as running. */
export function launchBackground(fixture: Fixture): Promise<RunningSubagent> {
	return launchBackgroundSubagentWithRuntime(params("writer"), launchContext(fixture.repo, fixture.parentSession), {
		getContextWindow: () => undefined,
	});
}

/** Launch `writer` as an interactive child (a fake herdr-core must be in place) without registering it as running. */
export function launchInteractive(fixture: Fixture): Promise<RunningSubagent> {
	const runtime: InteractiveLaunchRuntime = { getContextWindow: () => undefined, getShellReadyDelayMs: () => 0 };

	return launchInteractiveSubagent(params("writer"), launchContext(fixture.repo, fixture.parentSession), runtime);
}

export function worktreeOf(running: RunningSubagent): NonNullable<RunningSubagent["worktree"]> {
	assert.ok(running.worktree, "a worktree child keeps its worktree while it runs");

	return running.worktree;
}

/** Wait until the background child process the launch spawned has exited. */
export async function childExited(running: RunningSubagent): Promise<void> {
	const child = running.childProcess;

	assert.ok(child, "a background launch spawns a child");

	if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
}

/** A watcher's result for a child that exited; `overrides` shape the outcome (a timeout, an error, a ping). */
export function exitedResult(running: RunningSubagent, overrides: Partial<SubagentResult> = {}): SubagentResult {
	return { name: running.name, task: running.task, summary: "Done.", exitCode: 0, elapsed: 1, ...overrides };
}

/** The note the run end gave the parent, or a failure naming the result that has none. */
export function runEndNote(result: SubagentResult | undefined): string {
	const note = result?.worktreeRunEnd?.note;

	assert.ok(note !== undefined, `the run end reports on the worktree: ${JSON.stringify(result)}`);

	return note;
}

export interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
}

/** A promise the test settles, to hold one step of the run end while it checks another. */
export function deferred<T>(): Deferred<T> {
	const settlers: Array<(value: T) => void> = [];

	const promise = new Promise<T>((settle) => {
		settlers.push(settle);
	});

	return {
		promise,
		resolve: (value) => {
			for (const settle of settlers) settle(value);
		},
	};
}

/** The part of `node:fs/promises` a held record write replaces. */
interface RenameHost {
	rename: (from: string, to: string) => Promise<void>;
}

const fsPromises: RenameHost = createRequire(import.meta.url)("node:fs/promises");

export interface HeldRecordWrite {
	/** Settles once the write of the record with the held state reached its rename. */
	reached: Promise<void>;
	/** Let the held write go on, or fail it with `error`. */
	release(error?: Error): void;
	/** Put the real rename back; call it in `finally`. */
	restore(): void;
}

/**
 * Hold the rename that replaces `record.json` in `recordsFolder` with a
 * record in `state`, so a test can act while that record write is in
 * flight. Patches the shared `node:fs/promises` module and syncs its ESM
 * exports, which every importer of `rename` then sees.
 */
export function holdRecordWrite(recordsFolder: string, state: string): HeldRecordWrite {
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

	return {
		reached: reached.promise,
		release: (error) => outcome.resolve(error),
		restore: () => {
			outcome.resolve(undefined);
			fsPromises.rename = original;
			syncBuiltinESMExports();
		},
	};
}
