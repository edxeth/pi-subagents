import { listPage, parseSteps } from "../child-history-list.ts";
import type { HistoryScope } from "../child-history-entries.ts";
import { openPage } from "../child-history-open.ts";
import { compileSearch, type SearchPattern } from "../../../text/search-pattern.ts";
import { assert, describe, it } from "../../../../test/support/index.ts";
import { historyScope } from "../../../../test/support/history-scope.ts";
import { searchedWhole } from "../../../../test/support/unskipped-search.ts";
import {
	codemodeNestedSession,
	longStreamingReplySession,
	ObservationSession,
	parallelToolsSession,
	sequentialToolsSession,
	textBlock,
	thinkingBlock,
	toolCallBlock,
} from "../../../../test/support/observation-sessions.ts";

const PAGE = 16 * 1024;

function pattern(search: string) {
	const compiled = compileSearch(search);

	if (compiled.kind !== "ok") throw new Error(compiled.message);

	return compiled.pattern satisfies SearchPattern;
}

function listed(session: ObservationSession, steps = "1-", state = {}, search?: string) {
	return listedWhole(historyScope(session, state), steps, search);
}

function listedWhole(scope: HistoryScope, steps: string, search: string | undefined) {
	const request = { range: parseSteps(steps), pattern: search ? pattern(search) : undefined };

	return searchedWhole(
		() => listPage(scope, request, PAGE, { now: () => 0 }),
		(page) => page.shown.some((step) => step.note?.includes("partly searched")),
	);
}

function listedUnderRealClock(session: ObservationSession, search: string) {
	return listPage(historyScope(session), { range: parseSteps("1-"), pattern: pattern(search) }, PAGE);
}

void describe("step lists along the active branch (plan 3.1, 3.2)", () => {
	void it("labels sequential calls as complete, running, and without a result yet (live status finding 4)", async () => {
		const { session, state } = sequentialToolsSession();

		assert.deepEqual((await listed(session, "1-", state)).lines, [
			'1 12:00:00 user: "Run the checks one by one." (26 chars) · complete',
			'2 12:00:01 tool bash {"command":"npm run lint"} → ok, 7 B · complete',
			'3 12:00:01 tool bash {"command":"npm run typecheck"} → running',
			'4 12:00:01 tool bash {"command":"npm test"} → no result yet',
		]);
	});

	void it("labels parallel calls that run at once as running, and a running script as one running call", async () => {
		const parallel = parallelToolsSession();
		assert.deepEqual((await listed(parallel.session, "2-", parallel.state)).lines, [
			'2 12:00:01 tool read {"path":"src/a.ts"} → running',
			'3 12:00:01 tool read {"path":"src/b.ts"} → running',
		]);

		const script = codemodeNestedSession();
		assert.match(
			(await listed(script.session, "-1", script.state)).lines[0],
			/^2 12:00:01 tool codemode .* → running$/,
		);
	});

	void it("shows the reply and the result size of a finished call during a long streaming reply", async () => {
		const { session, state } = longStreamingReplySession();

		assert.deepEqual((await listed(session, "2-", state)).lines, [
			'2 12:00:01 reply: "Reading the notes first." (24 chars) · complete',
			'3 12:00:01 tool read {"path":"notes.md"} → ok, 2.9 KB · complete',
		]);
	});

	void it("drops thinking and system messages, and previews a failed call's and a failed reply's error", async () => {
		const session = new ObservationSession();
		session.system();
		session.user("Edit the file.");
		session.assistant([
			thinkingBlock("PRIVATE REASONING"),
			textBlock("Editing."),
			toolCallBlock("call-e", "edit", { path: "a.ts" }),
		]);
		session.toolResult("call-e", "edit", "oldText not found in a.ts", true);
		session.assistant([], { stopReason: "error", errorMessage: "provider overloaded" });
		const lines = (await listed(session)).lines;

		assert.ok(!lines.join("\n").includes("PRIVATE REASONING"));
		assert.deepEqual(lines.slice(1), [
			'2 12:00:02 reply: "Editing." (8 chars) · complete',
			'3 12:00:02 tool edit {"path":"a.ts"} → error, 25 B: "oldText not found in a.ts" · complete',
			'4 12:00:04 reply: "" (0 chars) error: "provider overloaded" · complete',
		]);
	});

	void it("keeps the steps before a compaction and records the compaction", async () => {
		const session = new ObservationSession();
		const first = session.user("Start.");
		session.assistant([textBlock("Step one.")]);
		session.compaction(first, 120_000);

		assert.equal(
			(await listed(session)).lines[2],
			"3 12:00:02 compaction: earlier context summarized (120000 tokens before) · complete",
		);
	});

	void it("marks a step a context edit removed from or replaced in the model's context", async () => {
		const session = new ObservationSession();
		session.assistant([toolCallBlock("call-1", "read", { path: "big.log" })]);
		const result = session.toolResult("call-1", "read", "huge output");
		const reply = session.assistant([textBlock("Done reading.")]);
		session.contextEdit(result, null);
		session.contextEdit(reply, "shortened");

		assert.deepEqual((await listed(session)).lines, [
			'1 12:00:00 tool read {"path":"big.log"} → ok, 11 B · complete [omitted from context]',
			'2 12:00:02 reply: "Done reading." (13 chars) · complete [replaced in context]',
		]);
	});

	void it("lists nested calls under their caller with their availability", async () => {
		const session = new ObservationSession();
		session.assistant([toolCallBlock("cm", "codemode", { code: "x" })]);
		session.toolResultWith("cm", "codemode", [textBlock("done")], {
			durationMs: 2000,
			nestedCalls: {
				complete: false,
				calls: [
					{ id: "cm/1", name: "bash", arguments: { command: "ls" }, status: "ok", durationMs: 5 },
					{ id: "cm/1/1", name: "read", argumentsBytes: 9000, status: "error", durationMs: 7, error: "boom" },
				],
			},
		});

		assert.deepEqual((await listed(session)).lines, [
			'1 12:00:00 tool codemode {"code":"x"} → ok, 4 B, 2.0s · nested record incomplete',
			'  1.1 12:00:00 tool bash {"command":"ls"} → ok, 0.0s · no output recorded',
			'    1.1.1 12:00:00 tool read (arguments omitted) → error, 0.0s: "boom" · no output recorded, arguments omitted',
		]);
	});

	void it("ignores a context edit made on an abandoned branch", async () => {
		const session = new ObservationSession();
		session.user("keep");
		const reply = session.assistant([textBlock("preserved")]);
		session.contextEdit(reply, null);
		session.moveLeaf(reply);
		session.user("other branch");

		assert.deepEqual((await listed(session)).lines, [
			'1 12:00:00 user: "keep" (4 chars) · complete',
			'2 12:00:01 reply: "preserved" (9 chars) · complete',
			'3 12:00:03 user: "other branch" (12 chars) · complete',
		]);
	});

	void it("names Pi's incomplete nested record without guessing why, and an omitted argument without a size verdict", async () => {
		const session = new ObservationSession();
		session.assistant([toolCallBlock("cm", "codemode", { code: "x" })]);
		session.toolResultWith("cm", "codemode", [textBlock("done")], {
			nestedCalls: {
				complete: false,
				calls: [
					{ id: "cm/1", name: "read", arguments: { x: "x".repeat(8100) }, status: "ok" },
					{ id: "cm/2", name: "read", argumentsBytes: 508, status: "ok" },
				],
			},
		});
		const scope = historyScope(session);
		const head = (await listPage(scope, { range: undefined, pattern: undefined }, PAGE)).lines[0];
		const small = await openPage(scope, { number: "1.2", cursor: undefined, pattern: undefined, context: 0 }, PAGE);
		const text = small.kind === "ok" ? small.page.lines.join("\n") : small.message;

		assert.match(head, / · nested record incomplete$/);
		assert.doesNotMatch(head, /dropped/);
		assert.match(text, /^1│ arguments: omitted by Pi \(508 B\)/m);
		assert.doesNotMatch(text, /over its size limit/);
	});

	void it("leaves abandoned entries out with their numbers kept, following an operator's branch move", async () => {
		const session = new ObservationSession();
		session.user("Try plan A.");
		const fork = session.assistant([textBlock("Plan A failed.")]);
		session.user("Abandoned branch.");
		const moved = { leafId: fork, at: session.clock };

		assert.deepEqual(
			(await listed(session, "1-", { branchMove: moved })).lines.map((line) => line.split(" ")[0]),
			["1", "2"],
		);
		session.moveLeaf(fork);
		session.user("Try plan B.");
		session.entries[session.entries.length - 1].timestamp = new Date(moved.at + 1000).toISOString();

		assert.deepEqual(
			(await listed(session, "1-", { branchMove: moved })).lines.map((line) => line.split(" ")[0]),
			["1", "2", "4"],
		);
	});

	void it("takes the last N, a closed range and an open range, and continues a page that is full", async () => {
		const session = new ObservationSession();

		for (let n = 1; n <= 30; n++) session.assistant([textBlock(`reply ${n} ${"z".repeat(300)}`)]);
		const numbers = async (steps: string) => (await listed(session, steps)).lines.map((line) => line.split(" ")[0]);

		assert.deepEqual(await numbers("-3"), ["28", "29", "30"]);
		assert.deepEqual(await numbers("5-7"), ["5", "6", "7"]);
		assert.deepEqual(await numbers("29-"), ["29", "30"]);
		assert.deepEqual(await numbers("7"), ["7"]);

		const small = await listPage(historyScope(session), { range: parseSteps("3-20"), pattern: undefined }, 1100);
		assert.deepEqual(
			small.lines.map((line) => line.split(" ")[0]),
			["3", "4", "5"],
		);
		assert.equal(small.more, "6-20");
	});

	void it("pages a script with 256 nested calls inside the group, continuing at a sub-number until every call was listed once", async () => {
		const session = new ObservationSession();
		session.assistant([toolCallBlock("cm", "codemode", { code: "x" })]);
		session.toolResultWith("cm", "codemode", [textBlock("done")], {
			nestedCalls: {
				complete: true,
				calls: Array.from({ length: 256 }, (_, n) => ({
					id: `cm/${n + 1}`,
					name: "read",
					arguments: { path: "x".repeat(80) },
					status: "error",
					error: "e".repeat(500),
				})),
			},
		});
		const scope = historyScope(session);
		const seen: string[] = [];
		let steps: string | undefined = "1-";

		for (let pages = 0; steps !== undefined; pages++) {
			assert.ok(pages < 100, "the continuation ends");
			// oxlint-disable-next-line no-await-in-loop -- each page names the next range
			const page = await listPage(scope, { range: parseSteps(steps), pattern: undefined }, PAGE);
			assert.ok(Buffer.byteLength(page.lines.join("\n")) <= PAGE, "every page stays within its budget");
			seen.push(...page.lines.map((line) => line.trim().split(" ")[0]));
			steps = page.more;
		}

		assert.deepEqual(seen, ["1", ...Array.from({ length: 256 }, (_, n) => `1.${n + 1}`)]);
	});

	void it("refuses a steps text that is no range", async () => {
		for (const text of ["", "-", "a-b", "1-2-3", "last 5"]) assert.equal(parseSteps(text), undefined, text);
	});
});

void describe("step search (plan 3.4)", () => {
	void it("lists matching steps with the first match, abandoned ones included and marked", async () => {
		const session = new ObservationSession();
		const first = session.user("deploy to staging");
		session.assistant([toolCallBlock("c1", "bash", { command: "echo nothing" })]);
		session.toolResult("c1", "bash", "line one\nDEPLOY failed: quota");
		session.moveLeaf(first);
		session.user("deploy again");
		const page = await listed(session, "1-", {}, "(?i)deploy");

		assert.deepEqual(page.lines, [
			'1 12:00:00 user: "deploy to staging" (17 chars) · complete · match line 1: "deploy to staging"',
			'2 12:00:01 tool bash {"command":"echo nothing"} → ok, 29 B · complete · abandoned · match line 5: "DEPLOY failed: quota"',
			'3 12:00:03 user: "deploy again" (12 chars) · complete · match line 1: "deploy again"',
		]);
		assert.deepEqual((await listed(session, "1-", {}, "absent")).lines, ["no entry matches"]);
	});

	void it("finds a multi-line match across the boundary of two search pieces of one step (F5)", async () => {
		const session = new ObservationSession();
		session.user(`${"x".repeat(8190)}a\nb`);

		assert.match((await listed(session, "1-", {}, "a\\nb")).lines[0], /^1 .* · match line 1: /);
	});

	void it("says a match may have been missed, not that no step matches, when a lookbehind reaches past its piece (F5)", async () => {
		const session = new ObservationSession();
		session.user(`${"x".repeat(8292)}NEEDLE${"z".repeat(5000)}`);
		const page = await listed(session, "1-", {}, "(?<=x{1200})NEEDLE");

		assert.ok(!page.lines.includes("no entry matches"), page.lines.join("\n"));
		assert.match([...page.lines, ...page.notes].join("\n"), /may have been missed/);
	});

	void it("searches arguments, output and nested call records, never thinking", async () => {
		const session = new ObservationSession();
		session.assistant([thinkingBlock("SECRET"), toolCallBlock("cm", "codemode", { code: "x" })]);
		session.toolResultWith("cm", "codemode", [textBlock("done")], {
			nestedCalls: {
				complete: true,
				calls: [{ id: "cm/1", name: "bash", arguments: { command: "SECRET-cmd" }, status: "ok" }],
			},
		});
		const page = await listed(session, "1-", {}, "SECRET");

		assert.equal(page.lines.length, 1);
		assert.match(page.lines[0], /^ {2}1\.1 .* match line 2: "command: SECRET-cmd"$/);
	});

	void it("matches content lines of a step, never its section labels", async () => {
		const session = new ObservationSession();
		session.assistant([toolCallBlock("c1", "bash", { command: "pytest -q" })]);
		session.toolResult("c1", "bash", "F.\nE   AssertionError: pill still visible", true);
		session.assistant([toolCallBlock("c2", "bash", { command: "false" })]);
		session.toolResult("c2", "bash", "exit code 1", true);
		const page = await listed(session, "1-", {}, "(?i)error");

		assert.equal(page.lines.length, 1, page.lines.join("\n"));
		assert.match(page.lines[0], /^1 .* · match line 5: "E {3}AssertionError: pill still visible"$/);
		assert.equal(page.shown[0]?.match, "E   AssertionError: pill still visible");
	});

	void it("ends a search page after about 50 ms of search work and continues at the step it reached (F11, plan 3.5)", async () => {
		const session = new ObservationSession();

		for (let n = 1; n <= 12; n++) session.user(`${"a".repeat(40)}!`);
		const page = await listedUnderRealClock(session, "^(a+)+$");

		assert.equal(page.more, "2-");
		assert.match(page.lines[0], /^1 .* partly searched: the pattern took over 50 ms on one 8 KB piece of it$/);
	});

	void it("continues a search inside a large group of nested calls, at a sub-number, until it ends", async () => {
		const session = new ObservationSession();
		session.assistant([toolCallBlock("cm", "codemode", { code: "x" })]);
		session.toolResultWith("cm", "codemode", [textBlock("done")], {
			nestedCalls: {
				complete: true,
				calls: Array.from({ length: 256 }, (_, n) => ({
					id: `cm/${n + 1}`,
					name: "read",
					arguments: { path: "x".repeat(80) },
					status: "error",
					error: "e".repeat(500),
				})),
			},
		});
		const scope = historyScope(session);
		const found: string[] = [];
		let steps: string | undefined = "1-";

		for (let pages = 0; steps !== undefined; pages++) {
			assert.ok(pages < 100, "the search continuation ends");
			// oxlint-disable-next-line no-await-in-loop -- each page names the next range
			const page = await listedWhole(scope, steps, "eee");
			found.push(...page.lines.filter((line) => line.includes("match line")).map((line) => line.trim().split(" ")[0]));
			assert.notEqual(page.more, steps, "the continuation moves on");
			steps = page.more;
		}

		assert.deepEqual(
			found,
			Array.from({ length: 256 }, (_, n) => `1.${n + 1}`),
		);
	});

	void it("marks a first step it could not finish and continues after it", async () => {
		const session = new ObservationSession();
		session.user(Array.from({ length: 12 }, () => `${"a".repeat(40)}!\n${"b".repeat(8160)}`).join("\n"));
		session.user("second");
		const page = await listedUnderRealClock(session, "^(a+)+$");

		assert.match(
			page.lines[0],
			/^1 .* not fully searched: the search time ran out in it; open it with search to search inside/,
		);
		assert.equal(page.more, "2-");
	});
});
