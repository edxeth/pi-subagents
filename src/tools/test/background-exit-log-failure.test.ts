import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { adoptJob } from "../../runtime/adopted-jobs.ts";
import { stopAllJobs } from "../../runtime/background-jobs.ts";
import type { BackgroundJob } from "../../runtime/background-jobs.ts";
import { exitDisplay } from "../background-command-display.ts";
import { jobExitReporter } from "../background-exit-report.ts";
import { afterEach, assert, createTestDir, describe, it } from "../../../test/support/index.ts";
import { type ExitDetails, exitRenderer, plain } from "../../../test/support/background-render.ts";

interface Sent {
	content: string;
	details: ExitDetails | undefined;
}

function endWithLogAsFolder() {
	const dir = createTestDir();
	const sent: Sent[] = [];

	const { report } = jobExitReporter({
		sendMessage: (message) => {
			const content = Array.isArray(message.content)
				? message.content.map((part) => ("text" in part ? part.text : "")).join("")
				: message.content;

			const details: ExitDetails = { ...Object(message.details) };

			sent.push({ content, details });
		},
	});

	const adopted = adoptJob({
		command: "work",
		cwd: dir,
		logPathFor: (id) => join(dir, `${id}.log`),
		abort: () => {},
		onEnd: report,
	});

	rmSync(adopted.job.logPath);
	mkdirSync(adopted.job.logPath);

	try {
		adopted.showOutput("late output");
	} catch (error) {
		adopted.job.logError = error instanceof Error ? error.message : String(error);
	}

	adopted.settle({ exitCode: 0 });

	return { sent, logPath: adopted.job.logPath };
}

void describe("the exit message of a job whose log cannot be read or written", () => {
	afterEach(async () => {
		await stopAllJobs();
	});

	void it("is sent, and its text says the log could not be read instead of an excerpt", () => {
		const { sent, logPath } = endWithLogAsFolder();

		assert.equal(sent.length, 1, "the exit message went out");
		const text = sent[0]?.content ?? "";

		assert.match(text, /exited 0/);
		assert.ok(text.includes(`Its log ${logPath} could not be read:`), text);
		assert.match(text, /The job's log could not be written:/);
		assert.ok(!text.includes("The log is empty"), text);
	});

	void it("draws both failures in its box and never an empty log", () => {
		const { sent } = endWithLogAsFolder();
		const message = sent[0];

		assert.ok(message);
		const rows = plain(exitRenderer()(message.details, message.content)).join("\n");

		assert.match(rows, /its log could not be read/);
		assert.match(rows, /its log could not be written/);
		assert.ok(!rows.includes("no output"), rows);
	});

	void it("draws a log that is gone at the job's end as gone, with no 'no output' row (review F8)", () => {
		const ended: BackgroundJob = {
			id: "j-66",
			state: "exited",
			command: "make",
			cwd: "/",
			startedAt: 0,
			endedAt: 10,
			exitCode: 0,
			logCuts: 0,
			logPath: "/gone",
		};

		const display = exitDisplay(ended, { tail: { lines: [], more: false, gone: true }, pruneError: undefined });
		const content = "Background job j-66 exited 0 after 0s: make. Its log /gone is gone.";
		const rows = plain(exitRenderer()({ ...ended, display }, content)).join("\n");

		assert.match(rows, /its log is gone/);
		assert.ok(!rows.includes("no output"), rows);
	});

	void it("draws an empty log after a failed write as the failure, with no 'no output' row (review F8)", () => {
		const ended: BackgroundJob = {
			id: "j-67",
			state: "exited",
			command: "make",
			cwd: "/",
			startedAt: 0,
			endedAt: 10,
			exitCode: 0,
			logCuts: 0,
			logPath: "/l",
			logError: "ENOSPC: no space left on device",
		};

		const display = exitDisplay(ended, { tail: { lines: [], more: false }, pruneError: undefined });

		const rows = plain(exitRenderer()({ ...ended, display }, "Background job j-67 exited 0 after 0s: make.")).join(
			"\n",
		);

		assert.match(rows, /its log could not be written/);
		assert.ok(!rows.includes("no output"), rows);
	});
});
