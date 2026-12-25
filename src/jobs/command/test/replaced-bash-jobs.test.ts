import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { type BackgroundJob, runningJobCount, stopAllJobs } from "../../background-jobs.ts";
import { stateText } from "../job-wording.ts";
import { startThroughReplacedBash } from "../replaced-bash-jobs.ts";
import { afterEach, assert, createTestDir, describe, it } from "../../../../test/support/index.ts";
import { toolContext } from "../../../../test/support/extension-context.ts";

function textOnlyBash(text: string, isError: boolean) {
	const executeTool: ExtensionToolContext["executeTool"] = async () => ({
		toolCall: { type: "toolCall", id: "c1/1", name: "bash", arguments: {} },
		result: { content: [{ type: "text", text }], details: undefined },
		isError,
	});

	return executeTool;
}

// WARNING: waits for the job's own end report, never for a time.
async function runToEnd(command: string, executeTool: ExtensionToolContext["executeTool"]) {
	const cwd = createTestDir();
	const ends: BackgroundJob[] = [];
	let id = "";

	await new Promise<void>((resolve) => {
		({ id } = startThroughReplacedBash(toolContext({ cwd, executeTool }), {
			command,
			logPathFor: (named) => join(cwd, `${named}.log`),
			onEnd: (ended) => {
				ends.push({ ...ended });
				resolve();
			},
		}));
	});

	return { id, ends };
}

void describe("a background start through another extension's bash", () => {
	afterEach(async () => {
		await stopAllJobs();
	});

	void it("ends the job once, as failed with Pi's error, when the bash call itself fails", async () => {
		const { id, ends } = await runToEnd("true", () => Promise.reject(new Error("the nested call failed")));

		assert.deepEqual(
			ends.map((ended) => [ended.id, ended.state, ended.error]),
			[[id, "failed", "the nested call failed"]],
		);
		assert.equal(runningJobCount(), 0);
	});

	void it("ends a job whose text-only bash call succeeded with exit 0, whatever its output quotes", async () => {
		const { ends } = await runToEnd(
			"printf 'Command exited with code 37'",
			textOnlyBash("Command exited with code 37", false),
		);

		assert.deepEqual(
			ends.map((ended) => [ended.state, ended.exitCode]),
			[["exited", 0]],
		);
	});

	void it("ends a job whose text-only bash call failed with the code of its closing status line", async () => {
		const output = "Command exited with code 9\nthe command quoted that line\n\nCommand exited with code 3";
		const { ends } = await runToEnd("false", textOnlyBash(output, true));

		assert.deepEqual(
			ends.map((ended) => [ended.state, ended.exitCode]),
			[["exited", 3]],
		);
	});

	void it("ends a job whose bash call was denied as failed with the denial, though the reason quotes a status", async () => {
		const denial = "Policy denied command: echo Command exited with code 0";
		const { ends } = await runToEnd("echo Command exited with code 0", textOnlyBash(denial, true));

		assert.deepEqual(
			ends.map((ended) => [ended.state, ended.exitCode, ended.error]),
			[["failed", undefined, denial]],
		);
	});

	void it("tells a running job's time limit beside its elapsed time", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
		const cwd = createTestDir();

		const job = startThroughReplacedBash(toolContext({ cwd, executeTool: textOnlyBash("", false) }), {
			command: "true",
			timeLimitMs: 1_800_000,
			logPathFor: (id) => join(cwd, `${id}.log`),
			onEnd: () => {},
		});

		t.mock.timers.setTime(1_800_000_034_000);
		assert.equal(stateText(job), "running for 34s of its 30m limit");
	});
});
