import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { type BackgroundJob, runningJobCount, stopAllJobs } from "../../src/runtime/background-jobs.ts";
import { stateText } from "../../src/tools/background-command-text.ts";
import { startThroughReplacedBash } from "../../src/tools/replaced-bash-jobs.ts";
import { afterEach, assert, createTestDir, describe, it, waitUntil } from "../support/index.ts";
import { toolContext } from "../support/extension-context.ts";

const WAIT_MS = 5000;

function textOnlyBash(text: string, isError: boolean) {
	const executeTool: ExtensionToolContext["executeTool"] = async () => ({
		toolCall: { type: "toolCall", id: "c1/1", name: "bash", arguments: {} },
		result: { content: [{ type: "text", text }], details: undefined },
		isError,
	});

	return executeTool;
}

void describe("a background start through another extension's bash", () => {
	afterEach(async () => {
		await stopAllJobs();
	});

	void it("ends the job once, as failed with Pi's error, when the bash call itself fails", async () => {
		const cwd = createTestDir();
		const ends: BackgroundJob[] = [];
		const ctx = toolContext({ cwd, executeTool: () => Promise.reject(new Error("the nested call failed")) });

		const job = startThroughReplacedBash(ctx, {
			command: "true",
			logPathFor: (id) => join(cwd, `${id}.log`),
			onEnd: (ended) => ends.push({ ...ended }),
		});

		await waitUntil(() => ends.length > 0, "the job's end", WAIT_MS);
		assert.deepEqual(
			ends.map((ended) => [ended.id, ended.state, ended.error]),
			[[job.id, "failed", "the nested call failed"]],
		);
		assert.equal(runningJobCount(), 0);
	});

	void it("ends a job whose text-only bash call succeeded with exit 0, whatever its output quotes", async () => {
		const cwd = createTestDir();
		const ends: BackgroundJob[] = [];

		startThroughReplacedBash(toolContext({ cwd, executeTool: textOnlyBash("Command exited with code 37", false) }), {
			command: "printf 'Command exited with code 37'",
			logPathFor: (id) => join(cwd, `${id}.log`),
			onEnd: (ended) => ends.push({ ...ended }),
		});

		await waitUntil(() => ends.length > 0, "the job's end", WAIT_MS);
		assert.deepEqual(
			ends.map((ended) => [ended.state, ended.exitCode]),
			[["exited", 0]],
		);
	});

	void it("ends a job whose text-only bash call failed with the code of its closing status line", async () => {
		const cwd = createTestDir();
		const ends: BackgroundJob[] = [];
		const output = "Command exited with code 9\nthe command quoted that line\n\nCommand exited with code 3";

		startThroughReplacedBash(toolContext({ cwd, executeTool: textOnlyBash(output, true) }), {
			command: "false",
			logPathFor: (id) => join(cwd, `${id}.log`),
			onEnd: (ended) => ends.push({ ...ended }),
		});

		await waitUntil(() => ends.length > 0, "the job's end", WAIT_MS);
		assert.deepEqual(
			ends.map((ended) => [ended.state, ended.exitCode]),
			[["exited", 3]],
		);
	});

	void it("ends a job whose bash call was denied as failed with the denial, though the reason quotes a status", async () => {
		const cwd = createTestDir();
		const ends: BackgroundJob[] = [];
		const denial = "Policy denied command: echo Command exited with code 0";

		startThroughReplacedBash(toolContext({ cwd, executeTool: textOnlyBash(denial, true) }), {
			command: "echo Command exited with code 0",
			logPathFor: (id) => join(cwd, `${id}.log`),
			onEnd: (ended) => ends.push({ ...ended }),
		});

		await waitUntil(() => ends.length > 0, "the job's end", WAIT_MS);
		assert.deepEqual(
			ends.map((ended) => [ended.state, ended.exitCode, ended.error]),
			[["failed", undefined, denial]],
		);
	});

	void it("tells a running job's time limit beside its elapsed time", async () => {
		const cwd = createTestDir();
		const ends: BackgroundJob[] = [];

		const job = startThroughReplacedBash(toolContext({ cwd, executeTool: textOnlyBash("", false) }), {
			command: "true",
			timeoutSeconds: 1800,
			logPathFor: (id) => join(cwd, `${id}.log`),
			onEnd: (ended) => ends.push({ ...ended }),
		});

		assert.match(stateText(job), /^running for 0s of its 30m 0s limit$/);
		await waitUntil(() => ends.length > 0, "the job's end", WAIT_MS);
	});
});
