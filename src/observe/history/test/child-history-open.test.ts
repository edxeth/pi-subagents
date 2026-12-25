import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openPage } from "../child-history-open.ts";
import type { HistoryScope } from "../child-history-entries.ts";
import { decodeCursor, encodeCursor } from "../../../text/history-cursor.ts";
import { compileSearch, type SearchPattern } from "../../../text/search-pattern.ts";
import { activeBranchLines, readHistoryIndex } from "../session-history-index.ts";
import { assert, createTestDir, describe, it } from "../../../../test/support/index.ts";
import { historyScope } from "../../../../test/support/history-scope.ts";
import { ObservationSession, toolCallBlock } from "../../../../test/support/observation-sessions.ts";
import { searchedWhole } from "../../../../test/support/unskipped-search.ts";

const FROZEN_CLOCK = { now: () => 0 };

function pattern(search: string) {
	const compiled = compileSearch(search);

	if (compiled.kind !== "ok") throw new Error(compiled.message);

	return compiled.pattern satisfies SearchPattern;
}

function oneLine(text: string) {
	const session = new ObservationSession();
	session.user(text);

	return historyScope(session);
}

async function opened(scope: HistoryScope, search?: string, cursor?: string, budget = 40_000) {
	const request = {
		number: "1",
		cursor: cursor === undefined ? undefined : decodeCursor(cursor),
		pattern: search === undefined ? undefined : pattern(search),
		context: 0,
	};

	const result = await searchedWhole(
		() => openPage(scope, request, budget, FROZEN_CLOCK),
		(outcome) => outcome.kind === "ok" && outcome.page.notes.some((note) => note.includes("piece was skipped")),
	);

	if (result.kind !== "ok") throw new Error(result.message);

	return result.page;
}

async function allMatches(scope: HistoryScope, search: string) {
	const shown: string[] = [];
	let cursor: string | undefined;

	for (let pages = 0; pages < 50; pages++) {
		// oxlint-disable-next-line no-await-in-loop -- each page names the next cursor
		const page = await opened(scope, search, cursor);

		for (const line of page.lines.slice(1)) {
			const window = /^ *(\d+)│ (…?)(.*?)(…?) {2}\[cursor "([^"]+)" reads on from here\]$/.exec(line);

			if (!window) continue;
			const from = decodeCursor(window[5])?.char ?? -1;
			shown.push(`${Number(window[1]) - 1}:${from}`);
		}

		if (page.next === undefined) return shown;
		assert.notEqual(page.next, cursor, "the search cursor moves on");
		cursor = page.next;
	}

	throw new Error("the search cursors did not end");
}

void describe("opening one step (plan 3.3)", () => {
	void it("finds matches in the content of a step, never in its section labels", async () => {
		const session = new ObservationSession();
		session.assistant([toolCallBlock("c1", "bash", { command: "pytest -q" })]);
		session.toolResult("c1", "bash", "F.\nE   AssertionError: pill", true);
		const page = await opened(historyScope(session), "(?i)error");
		const hits = page.lines.slice(1).flatMap((line) => /^ *(\d+)│/.exec(line)?.[1] ?? []);

		assert.deepEqual(hits, ["5"], page.lines.join("\n"));
	});

	void it("keeps the default head-and-tail page within the room the call has left", async () => {
		const scope = oneLine("x".repeat(30_000));
		const page = await opened(scope, undefined, undefined, 2500);

		assert.ok(Buffer.byteLength(page.lines.join("\n")) <= 2500, `${Buffer.byteLength(page.lines.join("\n"))} bytes`);
		assert.ok(page.next, "a cursor reads on from the cut");
	});

	void it("shows the entry's current text after Pi rewrote its session file (cached documents follow the rebuilt index)", async () => {
		const file = join(createTestDir(), "child.jsonl");

		const scopeOf = () => {
			const read = readHistoryIndex(file);

			if (read.kind !== "ok") throw new Error("no index");

			return {
				index: read.index,
				active: activeBranchLines(read.index, undefined),
				running: new Set<string>(),
				who: "a1b2",
				label: "auth-scout [a1b2]",
			} satisfies HistoryScope;
		};

		const first = new ObservationSession();
		first.user("ORIGINAL-VERY-LONG-VALUE");
		first.write(file);
		assert.match((await opened(scopeOf())).lines.join("\n"), /ORIGINAL/);

		const second = new ObservationSession();
		second.user("NEW");
		writeFileSync(file, "");
		second.write(file);
		const text = (await opened(scopeOf())).lines.join("\n");

		assert.match(text, /NEW/);
		assert.doesNotMatch(text, /ORIGINAL/);
	});
});

void describe("searching one opened step (plan 3.3, 3.4)", () => {
	void it("finds every match of a long line once, also those in the first window's overlap, and its cursors end", async () => {
		const scope = oneLine(`${"x".repeat(7168)}${"a".repeat(300)}${"x".repeat(2000)}`);
		const shown = await allMatches(scope, "a");
		const chars = shown.map((at) => Number(at.split(":")[1]));

		assert.equal(new Set(shown).size, shown.length, "no match is shown twice");
		assert.equal(shown.length, 300);
		assert.deepEqual(chars.slice(0, 2), [7168 - 150, 7169 - 150], "each window starts 150 characters before its match");
	});

	void it("keeps ^ and $ at the ends of the real line, not at the edges of a search window", async () => {
		const line = `${"x".repeat(7168)}NEEDLE${"x".repeat(4000)}`;

		assert.equal(/^NEEDLE/m.test(line), false);
		assert.deepEqual(await allMatches(oneLine(line), "^NEEDLE"), []);
		assert.deepEqual(await allMatches(oneLine(line), "x$"), [`0:${line.length - 1 - 150}`]);
		assert.deepEqual(await allMatches(oneLine(`${"y".repeat(9000)}${"x".repeat(9000)}`), "^y"), ["0:0"]);
	});

	void it("does not treat a cursor inside a line as the start of a line", async () => {
		const scope = oneLine(`${"x".repeat(20_000)}\nNEXT`);
		const rest = await opened(scope, "^x", encodeCursor({ entry: "1", line: 0, char: 5000 }));

		assert.deepEqual(rest.lines.slice(1), ["no line matches"]);
	});

	void it("finds a multi-line match across the boundary of two search pieces (F5)", async () => {
		const scope = oneLine(`${"x".repeat(8190)}a\nb`);

		assert.deepEqual(await allMatches(scope, "a\\nb"), [`0:${8190 - 150}`]);
	});

	void it("says a match may have been missed, not that no line matches, when a lookbehind reaches past its piece (F5)", async () => {
		const scope = oneLine(`${"x".repeat(8292)}NEEDLE${"z".repeat(5000)}`);
		const page = await opened(scope, "(?<=x{1200})NEEDLE");
		const text = page.lines.join("\n");

		assert.equal(/(?<=x{1200})NEEDLE/.test(`${"x".repeat(8292)}NEEDLE`), true);
		assert.ok(!page.lines.includes("no line matches"), text);
		assert.match([...page.lines, ...page.notes].join("\n"), /may have been missed/);
	});

	void it("steps over a whole emoji after an empty match under the u flag", async () => {
		const scope = oneLine(`${"😀".repeat(5000)}z`);

		assert.deepEqual(await allMatches(scope, "^"), ["0:0"]);
		assert.deepEqual(await allMatches(scope, "(?=z)"), ["0:9850"]);
	});
});
