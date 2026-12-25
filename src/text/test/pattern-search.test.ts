import { spawnSync } from "node:child_process";
import {
	documentItems,
	itemPosition,
	scanItems,
	searchDocument,
	type SearchItem,
	startSearchClock,
} from "../pattern-search.ts";
import { compileSearch, type SearchPattern } from "../search-pattern.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { searchedWhole } from "../../../test/support/unskipped-search.ts";

const FROZEN_CLOCK = { now: () => 0 };

const CHUNK_CHARS = firstPieceChars("x".repeat(100_000));

function firstPieceChars(line: string) {
	const [first] = documentItems([line], { line: 0, char: 0 });

	return first.until - first.from;
}

function pattern(search: string) {
	const compiled = compileSearch(search);

	if (compiled.kind !== "ok") throw new Error(compiled.message);

	return compiled.pattern satisfies SearchPattern;
}

async function allHits(search: string, lines: string[]) {
	const items = [...documentItems(lines, { line: 0, char: 0 })];

	const request = { items, groups: items.map((_, item) => item), firstPerGroup: false, maxHits: 1000 };

	const scan = await searchedWhole(
		() => scanItems(pattern(search), request, startSearchClock(FROZEN_CLOCK)),
		(outcome) => outcome.skipped.length > 0,
	);

	return scan.hits.map((hit) => itemPosition(items[hit.item], hit.index));
}

function plainItems(texts: string[]) {
	return texts.map(
		(text, line) =>
			({
				text,
				from: 0,
				until: text.length + 1,
				openEnd: false,
				origin: { line, char: 0, lineStarts: [0], partial: false },
			}) satisfies SearchItem,
	);
}

void describe("history search patterns (plan 3.4)", () => {
	void it("compiles with the u flag first, falls back without it, and takes (?i) for case-insensitive", async () => {
		assert.deepEqual(compileSearch("a.b"), { kind: "ok", pattern: { search: "a.b", source: "a.b", flags: "gmu" } });
		assert.deepEqual(compileSearch("npm \\-\\-x"), {
			kind: "ok",
			pattern: { search: "npm \\-\\-x", source: "npm \\-\\-x", flags: "gm" },
		});
		assert.equal(pattern("(?i)ERROR").flags, "gimu");
		assert.equal((await allHits("(?i)error", ["an Error here"])).length, 1);
	});

	void it("returns the engine's message and the pattern when neither form compiles", () => {
		const compiled = compileSearch("a(b");

		assert.equal(compiled.kind, "error");

		if (compiled.kind === "error") {
			assert.match(
				compiled.message,
				/^search pattern "a\(b" is not a valid JavaScript regular expression: .*Unterminated group/,
			);
		}
	});

	void it("cuts a long invalid pattern in its error, also inside the engine's message (plan 2)", () => {
		const compiled = compileSearch("(".repeat(60_000));

		assert.equal(compiled.kind, "error");
		assert.ok(compiled.kind === "error" && compiled.message.length < 1000, "the error stays short");
	});

	void it("finds matches by line and character, across chunk boundaries of many lines", async () => {
		const lines = Array.from({ length: 3000 }, (_, n) => (n % 1000 === 999 ? `line ${n} NEEDLE` : `line ${n}`));

		assert.deepEqual(await allHits("NEEDLE", lines), [
			{ line: 999, char: 9 },
			{ line: 1999, char: 10 },
			{ line: 2999, char: 10 },
		]);
	});

	void it("finds a match at the border of two windows of a long line once", async () => {
		const inBorder = `${"x".repeat(CHUNK_CHARS - 500)}NEEDLE${"y".repeat(2 * CHUNK_CHARS)}`;

		assert.deepEqual(await allHits("NEEDLE", [inBorder]), [{ line: 0, char: CHUNK_CHARS - 500 }]);
	});

	void it("finds a match that straddles two windows of a long line once", async () => {
		const at = CHUNK_CHARS - 5;
		const line = `${"x".repeat(at)}NEEDLE-in-the-overlap${"y".repeat(3 * CHUNK_CHARS)}NEEDLE`;

		assert.deepEqual(await allHits("NEEDLE", [line]), [
			{ line: 0, char: at },
			{ line: 0, char: line.length - 6 },
		]);
	});

	void it("keeps ^, $ and lookbehind at the real line ends, not at window edges (plan 3.4)", async () => {
		const line = `${"x".repeat(CHUNK_CHARS)}NEEDLE${"x".repeat(CHUNK_CHARS)}`;

		assert.deepEqual(await allHits("^NEEDLE", [line]), []);
		assert.deepEqual(await allHits("x$", [line]), [{ line: 0, char: line.length - 1 }]);
		assert.deepEqual(await allHits("(?<=x)NEEDLE", [line]), [{ line: 0, char: CHUNK_CHARS }]);
		assert.deepEqual(await allHits("^x", [line]), [{ line: 0, char: 0 }]);
	});

	void it("finds a multi-line match that runs across the boundary of two chunks of short lines (F5)", async () => {
		const lines = ["x".repeat(8000), "a", `b${"y".repeat(500)}`];

		assert.deepEqual(await allHits("a\\nb", lines), [{ line: 1, char: 0 }]);
	});

	void it("steps over a whole emoji after an empty match under the u flag", async () => {
		const items = plainItems(["😀x", "later"]);

		const request = { items, groups: [0, 1], firstPerGroup: false, maxHits: 200 };

		const scan = await searchedWhole(
			() => scanItems(pattern("(?:)"), request, startSearchClock(FROZEN_CLOCK)),
			(outcome) => outcome.skipped.length > 0,
		);

		assert.deepEqual(
			scan.hits.map((hit) => [hit.item, hit.index]),
			[
				[0, 0],
				[0, 2],
				[0, 3],
				[1, 0],
				[1, 1],
				[1, 2],
				[1, 3],
				[1, 4],
				[1, 5],
			],
		);
	});

	void it("cuts a catastrophic pattern on one chunk, skips that chunk, and searches the rest", async () => {
		const evil = `${"a".repeat(40)}!`;
		const items = plainItems(["aaa", evil, "aaa"]);

		const request = { items, groups: [0, 1, 2], firstPerGroup: false, maxHits: 10 };

		const scan = await searchedWhole(
			() => scanItems(pattern("^(a+)+$"), request, startSearchClock(FROZEN_CLOCK)),
			(outcome) => outcome.skipped.some((piece) => items[piece.item].text !== evil),
		);

		assert.deepEqual(
			scan.skipped.map((piece) => piece.item),
			[1],
		);
		assert.deepEqual(
			scan.hits.map((hit) => hit.item),
			[0, 2],
		);
		assert.equal(scan.reached.item, 3);
	});

	void it("yields to the event loop between search slices of one call (plan 3.5)", async () => {
		const evil = `${"a".repeat(40)}!`;
		const items = plainItems(["aaa", evil, "aaa", evil, "aaa"]);
		let ticks = 0;
		const tick = setInterval(() => ticks++, 1);

		try {
			const scan = await scanItems(
				pattern("^(a+)+$"),
				{ items, groups: items.map((_, item) => item), firstPerGroup: false, maxHits: 10 },
				startSearchClock(FROZEN_CLOCK),
			);

			assert.equal(scan.reached.item, items.length);
			assert.ok(ticks > 0, "a timer ran while the search went on");
		} finally {
			clearInterval(tick);
		}
	});

	void it("ends one call's search after about 50 ms of work and says where it got to (F11, plan 3.5)", async () => {
		const evil = `${"a".repeat(40)}!`;
		const items = plainItems([evil, evil, evil]);

		const scan = await scanItems(
			pattern("^(a+)+$"),
			{ items, groups: [0, 1, 2], firstPerGroup: false, maxHits: 10 },
			startSearchClock(),
		);

		assert.deepEqual(
			scan.skipped.map((piece) => piece.item),
			[0],
		);
		assert.equal(scan.reached.item, 1, "the next call starts at the second piece");
	});

	void it("stops a long search at the next slice once its abort signal fires (F14)", async () => {
		const evil = `${"a".repeat(40)}!`;
		const items = plainItems(Array.from({ length: 20 }, () => evil));
		const abort = new AbortController();
		const timer = setTimeout(() => abort.abort(), 1);

		try {
			const scan = await scanItems(
				pattern("^(a+)+$"),
				{ items, groups: items.map((_, item) => item), firstPerGroup: false, maxHits: 10 },
				startSearchClock({ callMs: 10_000, signal: abort.signal }),
			);

			assert.ok(scan.reached.item >= 1 && scan.reached.item <= 2, `reached piece ${scan.reached.item}`);
		} finally {
			clearTimeout(timer);
		}
	});

	void it("stops at the first match of a group when asked", async () => {
		const items = plainItems(["a a", "a", "b", "a"]);

		const request = { items, groups: [0, 0, 1, 2], firstPerGroup: true, maxHits: 10 };

		const scan = await searchedWhole(
			() => scanItems(pattern("a"), request, startSearchClock(FROZEN_CLOCK)),
			(outcome) => outcome.skipped.length > 0,
		);

		assert.deepEqual(
			scan.hits.map((hit) => [hit.item, hit.index]),
			[
				[0, 0],
				[3, 0],
			],
		);
	});
});

const SEARCH_UNDER_BUN = `
const { documentItems, searchDocument } = await import(process.env.PATTERN_SEARCH_URL);
const slow = { search: "slow", source: "^(a+)+$", flags: "gm" };
const found = await searchDocument(documentItems(["a".repeat(24) + "!"], { line: 0, char: 0 }), slow, 10, {});
console.log(JSON.stringify(found.skipped));
`;

void describe("recognizing a stopped search on every runtime", () => {
	void it("takes Bun's timeout error, whose code is inherited rather than an own property, as a stopped search", () => {
		const result = spawnSync("bun", ["-e", SEARCH_UNDER_BUN], {
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				PATTERN_SEARCH_URL: new URL("../pattern-search.ts", import.meta.url).href,
			},
			encoding: "utf8",
		});

		assert.equal(result.error, undefined);
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), [{ line: 0, char: 0 }], "the slow piece is skipped, not thrown");
	});

	void it("throws an error that is no timeout", async () => {
		const broken = { search: "(", source: "(", flags: "gm" } satisfies SearchPattern;

		await assert.rejects(
			searchedWhole(
				() => searchDocument(documentItems(["text"], { line: 0, char: 0 }), broken, 10, FROZEN_CLOCK),
				(found) => found.skipped.length > 0,
			),
			{ name: "SyntaxError" },
		);
	});
});
