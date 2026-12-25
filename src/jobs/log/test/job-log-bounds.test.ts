import { closeSync, ftruncateSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import type { ChildJob } from "../../../child-state/child-state-sidecar.ts";
import { compileSearch } from "../../../text/search-pattern.ts";
import { openJobPage } from "../child-job-open.ts";
import { decodeCursor } from "../../../text/history-cursor.ts";
import type { CursorPosition } from "../../../text/history-cursor.ts";
import { assert, describe, it } from "../../../../test/support/index.ts";
import { childJobLogPath, writeChildJobLog } from "../../../../test/support/observation-sessions.ts";

const MIB = 1024 * 1024;

let sessions = 0;

function freshSession() {
	sessions++;

	return `/tmp/sessions/2026-11-29T10-00-00-000Z_bounds-${sessions}.jsonl`;
}

function job(logPath: string, overrides: Partial<ChildJob> = {}) {
	return {
		id: "j-3f2a",
		command: "make",
		state: "exited",
		exitCode: 0,
		startedAt: 0,
		logPath,
		...overrides,
	} satisfies ChildJob;
}

interface OpenOptions {
	cursor?: CursorPosition;
	search?: string;
	budget?: number;
}

async function open(sessionFile: string, logged: ChildJob, options: OpenOptions = {}) {
	const compiled = options.search === undefined ? undefined : compileSearch(options.search);

	if (compiled?.kind === "error") throw new Error(compiled.message);

	const result = await openJobPage(
		{ who: "abc", label: "builder [abc]", sessionFile, jobs: [logged], now: 10_000 },
		{ number: logged.id, cursor: options.cursor, pattern: compiled?.pattern, context: 0 },
		options.budget ?? 16_384,
		{},
	);

	if (result.kind === "error") throw new Error(result.message);

	return result;
}

function heldBytes() {
	const memory = process.memoryUsage();

	return memory.heapUsed + memory.external;
}

function sparseLog(sessionFile: string, bytes: number) {
	const path = childJobLogPath(sessionFile, "j-3f2a");
	mkdirSync(dirname(path), { recursive: true });
	const fd = openSync(path, "w");
	ftruncateSync(fd, bytes);
	closeSync(fd);

	return path;
}

void describe("job log pages read bounded windows of the log (job review F3, F11)", () => {
	void it("pages a log of 160,000 short lines without a stack overflow (F3)", async () => {
		const session = freshSession();
		const opened = await open(session, job(writeChildJobLog(session, "j-3f2a", "x\n".repeat(160_000))));

		assert.ok(opened.next, "a cursor reads on");
		assert.ok(Buffer.byteLength(opened.lines.join("\n")) <= 16_384);
	});

	void it("opens, pages and searches a 64 MiB single-line log with bounded memory (F3)", async () => {
		const session = freshSession();
		const logged = job(sparseLog(session, 64 * MIB));
		const heapBefore = heldBytes();
		const first = await open(session, logged);
		const cursor = decodeCursor(first.next ?? "");

		assert.ok(cursor, "the first page gives a cursor");
		const page = await open(session, logged, { cursor });
		const searched = await open(session, logged, { search: "NEVER_THERE" });

		for (const result of [first, page, searched]) assert.ok(Buffer.byteLength(result.lines.join("\n")) <= 16_384);
		assert.ok(searched.next, "a search that ran out of time hands on a cursor");
		assert.ok(heldBytes() - heapBefore < 32 * MIB, "no part of the log near its size is held");
	});

	void it("hands the user view at most 400 lines of at most 1000 characters from the end (F3)", async () => {
		const session = freshSession();
		const lines = Array.from({ length: 500 }, (_, index) => `line ${index + 1}`);

		lines[449] = `line 450 ${"x".repeat(5000)}`;
		const { output } = await open(session, job(writeChildJobLog(session, "j-3f2a", `${lines.join("\n")}\n`)));

		assert.equal(output.lines.length, 400);
		assert.equal(output.lines[0], "line 101");
		assert.equal(output.lines.at(-1), "line 500");
		assert.match(output.lines[349] ?? "", /^line 450 x+/);
		assert.ok(output.lines.every((line) => line.length <= 1000));
		assert.match(output.more ?? "", /the log has earlier lines/);
	});

	void it("pages a long command within the page budget, every row reached in order (closure F3)", async () => {
		for (const [command, budget] of [
			["\n".repeat(2048), 16_384],
			["\n".repeat(2048), 2048],
			[`${"\u0001".repeat(1024)}${"é".repeat(500)}`, 1024],
		] as const) {
			const session = freshSession();
			const logged = job(writeChildJobLog(session, "j-3f2a", "ok\n"), { command });
			const rows: string[] = [];
			// oxlint-disable-next-line no-await-in-loop -- one command after the other, each paged to its end
			let result = await open(session, logged, { budget });

			for (let pages = 0; pages < 500; pages++) {
				assert.ok(Buffer.byteLength(result.lines.join("\n")) <= budget, `page ${pages} is within ${budget} bytes`);
				rows.push(...result.lines.slice(1));

				if (!result.next) break;
				const cursor = decodeCursor(result.next);

				assert.ok(cursor);
				// oxlint-disable-next-line no-await-in-loop -- each page continues from the cursor of the one before
				result = await open(session, logged, { cursor, budget });
			}

			const numbers = rows.map((row) => Number(/^ *(\d+)│/.exec(row)?.[1]));
			const lines = command.split("\n").length;

			assert.deepEqual(
				[...new Set(numbers)],
				Array.from({ length: lines + 3 }, (_, line) => line + 1),
			);
			assert.match(rows.at(-1) ?? "", /│ ok$/);
		}
	});

	void it("keeps the end of a long last line in the user view's tail, marking its cut start (closure F17)", async () => {
		const session = freshSession();

		const opened = await open(
			session,
			job(writeChildJobLog(session, "j-3f2a", `${"x".repeat(50_000)}LATEST_SENTINEL`)),
		);

		const last = opened.output.lines.at(-1) ?? "";

		assert.ok(last.length <= 1000);
		assert.ok(last.startsWith("…"), last.slice(0, 20));
		assert.ok(last.endsWith("LATEST_SENTINEL"), last.slice(-20));
	});

	void it("tells an empty log from a log of one blank line (F11)", async () => {
		const empty = freshSession();
		const blank = freshSession();
		const none = await open(empty, job(writeChildJobLog(empty, "j-3f2a", "")));
		const one = await open(blank, job(writeChildJobLog(blank, "j-3f2a", "\n")));

		assert.deepEqual(none.lines.slice(1), ["1│ command:", "2│ make", "3│ output: none yet"]);
		assert.deepEqual(one.lines.slice(1), ["1│ command:", "2│ make", "3│ output:", "4│ "]);
	});

	void it("says the command was cut when the state file says so, whatever its length (F11)", async () => {
		const session = freshSession();
		const path = writeChildJobLog(session, "j-3f2a", "ok\n");
		const cut = await open(session, job(path, { command: `${"é".repeat(1000)}…`, commandCut: true }));
		const whole = await open(session, job(path, { command: "ends with an ellipsis…" }));

		assert.match(cut.lines.join("\n"), /the state file keeps the first 2 KB of the command/);
		assert.doesNotMatch(whole.lines.join("\n"), /the state file keeps the first 2 KB/);
	});
});
