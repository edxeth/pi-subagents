import type { ChildJob } from "../../../child-state/child-state-sidecar.ts";
import { compileSearch } from "../../../observe/history/search-pattern.ts";
import { openJobPage } from "../child-job-open.ts";
import { decodeCursor } from "../../../text/history-cursor.ts";
import { assert, describe, it } from "../../../../test/support/index.ts";
import { writeChildJobLog } from "../../../../test/support/observation-sessions.ts";

let sessions = 0;

const FROZEN_CLOCK = { now: () => 0 };

function freshSession() {
	sessions++;

	return `/tmp/sessions/2026-11-29T10-00-00-000Z_search-${sessions}.jsonl`;
}

async function search(
	log: string,
	pattern: string,
	options: { command?: string; context?: number; cursor?: string } = {},
) {
	const sessionFile = freshSession();
	const logPath = writeChildJobLog(sessionFile, "j-3f2a", log);

	const job = {
		id: "j-3f2a",
		command: options.command ?? "make",
		state: "running",
		startedAt: 0,
		logPath,
	} satisfies ChildJob;

	const compiled = compileSearch(pattern);

	if (compiled.kind === "error") throw new Error(compiled.message);

	const result = await openJobPage(
		{ who: "abc", label: "builder [abc]", name: "builder", sessionFile, jobs: [job], now: 0 },
		{
			number: job.id,
			cursor: options.cursor === undefined ? undefined : decodeCursor(options.cursor),
			pattern: compiled.pattern,
			context: options.context ?? 0,
		},
		16_384,
		FROZEN_CLOCK,
	);

	if (result.kind === "error") throw new Error(result.message);

	return result.lines.slice(1);
}

void describe("a job search shows the context it was asked for around long lines (closure F15)", () => {
	void it("shows the start of a long line before the match, cut and marked", async () => {
		const rows = await search(`PREVIOUS_SENTINEL ${"a".repeat(10_000)}\nNEEDLE\n`, "NEEDLE", { context: 1 });

		assert.match(rows.join("\n"), /^ *4│ PREVIOUS_SENTINEL a+…$/m);
		assert.match(rows.join("\n"), /^ *5│ NEEDLE$/m);
	});

	void it("shows the start of a long line after the match, cut and marked", async () => {
		const rows = await search(`NEEDLE\nNEXT_SENTINEL ${"b".repeat(10_000)}\n`, "NEEDLE", { context: 1 });

		assert.match(rows.join("\n"), /^ *4│ NEEDLE$/m);
		assert.match(rows.join("\n"), /^ *5│ NEXT_SENTINEL b+…$/m);
	});

	void it("shows the lines around a long matching line", async () => {
		const rows = await search(`BEFORE_CONTEXT\n${"x".repeat(500)}NEEDLE\nAFTER_CONTEXT\n`, "NEEDLE", { context: 1 });

		assert.match(rows.join("\n"), /^ *4│ BEFORE_CONTEXT$/m);
		assert.match(rows.join("\n"), /^ *5│ …x+NEEDLE/m);
		assert.match(rows.join("\n"), /^ *6│ AFTER_CONTEXT$/m);
	});

	void it("says which context lines it cannot show next to a line longer than it reads", async () => {
		const rows = await search(`FAR_BACK\n${"c".repeat(400_000)}\nNEEDLE\n`, "NEEDLE", { context: 2 });
		const text = rows.join("\n");

		assert.doesNotMatch(text, /FAR_BACK/);
		assert.match(text, /^ *5│ …c+$/m);
		assert.match(text, /1 line before line 5 is not shown/);
		assert.match(text, /^ *6│ NEEDLE$/m);
	});
});

void describe("a job search covers the command as well as the log (closure F16)", () => {
	void it("finds a match in the command only", async () => {
		const rows = await search("output only\n", "COMMAND_ONLY", { command: "printf COMMAND_ONLY" });

		assert.match(rows.join("\n"), /^ *2│ printf COMMAND_ONLY$/m);
		assert.doesNotMatch(rows.join("\n"), /no line matches/);
	});

	void it("finds a match in the command of a job with an empty log", async () => {
		const rows = await search("", "COMMAND_ONLY", { command: "printf COMMAND_ONLY" });

		assert.match(rows.join("\n"), /^ *2│ printf COMMAND_ONLY$/m);
	});

	void it("finds matches in the command and then in the log, numbered as the document", async () => {
		const rows = await search("first\nNEEDLE in the log\n", "NEEDLE", { command: "echo NEEDLE" });

		assert.deepEqual(
			rows.filter((row) => row.includes("NEEDLE")),
			["2│ echo NEEDLE", "5│ NEEDLE in the log"],
		);
	});

	void it("does not search the command: and output: labels", async () => {
		const rows = await search("compiled\n", "command:|output:");

		assert.deepEqual(rows, ["no line matches"]);
	});
});
