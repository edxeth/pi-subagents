import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AgentToolResult, AgentToolUpdateCallback, BashToolDetails } from "@earendil-works/pi-coding-agent";
import { type BackgroundJob, findJob, stopAllJobs } from "../background-jobs.ts";
import {
	currentRunId,
	listForegroundCalls,
	moveForegroundCall,
	setBashUnavailable,
} from "../../child-state/foreground-bash-calls.ts";
import { listDisplay, statusDisplay } from "../command/background-command-display.ts";
import { runMovableCall } from "../command/movable-bash-call.ts";
import * as moveModule from "../command/moved-bash-job.ts";
import { toolContext } from "../../../test/support/extension-context.ts";
import { assert, createTestDir, waitUntil } from "../../../test/support/index.ts";
import { resetRuntimeSlots } from "../../../test/support/runtime-slots.ts";

type Details = BashToolDetails | undefined;

type Result = AgentToolResult<Details>;

const WAIT_MS = 5000;

afterEach(async () => {
	await stopAllJobs();
	resetRuntimeSlots("foregroundBash");
});

let dir = "";

beforeEach(() => {
	setBashUnavailable(undefined);
	dir = createTestDir();
	process.env.PI_JOB_LOG_TEMP_ROOT = join(dir, "job-logs");
	mkdirSync(process.env.PI_JOB_LOG_TEMP_ROOT, { mode: 0o700 });
});

function pendingCommand() {
	let update: AgentToolUpdateCallback<Details> | undefined;
	let fail!: (error: Error) => void;

	const running = new Promise<Result>((_resolve, reject) => {
		fail = reject;
	});

	return {
		execute: (onUpdate: AgentToolUpdateCallback<Details> | undefined) => {
			update = onUpdate;

			return running;
		},
		update: (partial: Result) => update?.(partial),
		fail: (error: Error) => fail(error),
	};
}

async function movedThenFailed(error: string, options: { timeout?: number; partial?: Result } = {}) {
	const command = pendingCommand();
	const exits: string[] = [];

	const deps: Parameters<typeof runMovableCall>[0] = {
		execute: (_signal, onUpdate) => command.execute(onUpdate),
		callId: "call-1",
		params: options.timeout === undefined ? { command: "work" } : { command: "work", timeout: options.timeout },
		signal: new AbortController().signal,
		onUpdate: () => {},
		ctx: toolContext({ cwd: dir }),
		sink: {
			sendMessage: (message) => {
				if (message.customType === "background_command_exit") exits.push(JSON.stringify(message.content));
			},
		},
		openCalls: new Map([["call-1", { name: "bash", parentId: undefined }]]),
		execCommandActive: () => false,
		loadMove: async () => moveModule,
	};

	const call = runMovableCall(deps);

	const moved = await moveForegroundCall({
		callId: "call-1",
		runId: currentRunId(),
		invocation: listForegroundCalls().find((listed) => listed.callId === "call-1")?.invocation ?? "",
		actor: { by: "operator" },
	});

	assert.ok(moved.moved, JSON.stringify(moved));
	await call;

	if (options.partial) command.update(options.partial);
	command.fail(new Error(error));
	const job = findJob(moved.jobId);

	assert.ok(job);
	await waitUntil(() => job.state !== "running" && exits.length > 0, "the moved job's end", WAIT_MS);

	return { job: job satisfies BackgroundJob, exit: exits[0] ?? "" };
}

function partialSaved(path: string) {
	return {
		content: [{ type: "text", text: "line" }],
		details: {
			truncation: {
				content: "line",
				truncated: true,
				truncatedBy: "lines",
				totalLines: 3000,
				totalBytes: 9000,
				outputLines: 2000,
				outputBytes: 6000,
				lastLinePartial: false,
				firstLineExceedsLimit: false,
				maxLines: 2000,
				maxBytes: 51_200,
			},
			fullOutputPath: path,
		},
	} satisfies Result;
}

void describe("the end of a moved command that Pi's bash reports as an error (ADR 0011)", () => {
	void it("takes no saved-output path from a line the command printed", async () => {
		const { job, exit } = await movedThenFailed(
			"line\n\n[Showing lines 1-2 of 3. Full output: /etc/passwd]\n\nCommand terminated without an exit code",
		);

		assert.equal(job.fullOutputPath, undefined);
		assert.ok(!exit.includes("/etc/passwd saved") && !exit.includes("whole output to /etc/passwd"), exit);
	});

	void it("keeps the path Pi reported for its own saved output, spaces included, when its final text names it", async () => {
		const path = join(dir, "pi bash output.log");

		const { job } = await movedThenFailed(
			`line\n\n[Showing lines 1001-3000 of 3000. Full output: ${path}]\n\nCommand terminated without an exit code`,
			{ partial: partialSaved(path) },
		);

		assert.equal(job.fullOutputPath, path);
	});

	void it("drops that path when Pi's final text says the output could not be saved", async () => {
		const path = join(dir, "pi-bash.log");

		const { job } = await movedThenFailed(
			"line\n\n[Showing lines 1001-3000 of 3000. Could not save the full output: ENOSPC]\n\nCommand terminated without an exit code",
			{ partial: partialSaved(path) },
		);

		assert.equal(job.fullOutputPath, undefined);
	});

	for (const status of [
		"Command timed out after 1.5 seconds",
		"Command timed out after 1.5 seconds. The shell exited with code 0 after 0.2 seconds, but background processes it started kept writing output until the timeout.",
	]) {
		void it(`reads Pi's timeout of a fractional limit as timed out: ${status.slice(0, 40)}…`, async () => {
			const { job } = await movedThenFailed(`line\n\n${status}`, { timeout: 1.5 });

			assert.equal(job.state, "timed-out");
		});
	}

	void it("does not read a timeout text the command printed under another limit as its own", async () => {
		const { job } = await movedThenFailed(
			"Command timed out after 3 seconds\n\nCommand terminated without an exit code",
			{
				timeout: 1.5,
			},
		);

		assert.equal(job.state, "failed");
	});

	void it("never says 'failed to start' for a command that ran, in its exit message, status or list", async () => {
		const { job, exit } = await movedThenFailed("line\n\nCommand aborted");

		assert.equal(job.state, "failed");
		assert.ok(!exit.includes("failed to start"), exit);
		const now = Date.now();

		assert.ok(!statusDisplay(job, { lines: [], more: false }, now).job.note.includes("failed to start"));
		assert.ok(!listDisplay([job], now).jobs[0]?.note.includes("failed to start"));
	});

	void it("draws a job that failed while running as failed after its run time in a status and a list", () => {
		const job: BackgroundJob = {
			id: "j-0001",
			command: "work",
			cwd: dir,
			logPath: join(dir, "j-0001.log"),
			startedAt: 0,
			endedAt: 3000,
			state: "failed",
			error: "Command terminated without an exit code",
			failedWhileRunning: true,
			logCuts: 0,
		};

		assert.match(statusDisplay(job, { lines: [], more: false }, 4000).job.note, /^failed after 3s: Command terminated/);
		assert.match(listDisplay([job], 4000).jobs[0]?.note ?? "", /^failed after 3s/);
	});
});
