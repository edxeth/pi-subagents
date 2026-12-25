import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { RunningSubagent } from "../../src/types.ts";

export async function childClosed(running: RunningSubagent) {
	const child = running.childProcess;
	assert.ok(child, "the launch started a child process");
	const exited = child.exitCode !== null || child.signalCode !== null;
	const streamsClosed = [child.stdout, child.stderr].every((stream) => stream === null || stream.destroyed);

	if (exited && streamsClosed) return;
	child.ref();
	await once(child, "close");
}

export async function readWhenChildClosed(running: RunningSubagent, path: string) {
	await childClosed(running);

	return readFileSync(path, "utf8");
}
