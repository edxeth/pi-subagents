import * as fc from "fast-check";
import { type EntryDocument, searchItems } from "../entry-document.ts";
import type { DocPosition } from "../../../text/document-pages.ts";
import { itemPosition, scanItems, startSearchClock } from "../../../text/pattern-search.ts";
import { compileSearch } from "../../../text/search-pattern.ts";
import { assert, describe, it } from "../../../../test/support/index.ts";

const PATTERNS = ["^$", "a\\nb", "^b", "a$", "b\\n\\na", "^", "rguments", "output"];

async function hits(document: EntryDocument, search: string, start: DocPosition) {
	const compiled = compileSearch(search);

	if (compiled.kind !== "ok") throw new Error(compiled.message);
	const items = [...searchItems(document, start)];

	const scan = await scanItems(
		compiled.pattern,
		{ items, groups: items.map((_, item) => item), firstPerGroup: false, maxHits: 100_000 },
		startSearchClock({ callMs: 60_000 }),
	);

	assert.equal(scan.reached.item, items.length, "the search ran to the end");

	return scan.hits.map((hit) => itemPosition(items[hit.item], hit.index));
}

function contentHits(document: EntryDocument, search: string, start: DocPosition) {
	const labels = new Set(document.labels);
	const found: DocPosition[] = [];
	let line = 0;

	while (line < document.lines.length) {
		if (labels.has(line)) {
			line++;
			continue;
		}

		const first = line;

		while (line < document.lines.length && !labels.has(line)) line++;
		const run = document.lines.slice(first, line);
		const starts = run.map((_, at) => run.slice(0, at).reduce((sum, each) => sum + each.length + 1, 0));
		const re = new RegExp(search, "gm");
		const text = run.join("\n");

		for (let match = re.exec(text); match !== null; match = re.exec(text)) {
			let at = 0;

			while (at + 1 < starts.length && starts[at + 1] <= match.index) at++;
			const position = { line: first + at, char: match.index - starts[at] };

			if (position.line > start.line || (position.line === start.line && position.char >= start.char)) {
				found.push(position);
			}

			if (match[0].length === 0) re.lastIndex = match.index + 1;
		}
	}

	return found;
}

const contentLine = fc.constantFrom("", "a", "b", "ab", "ba", "aab", "output");

const part = fc.oneof(
	fc.record({ label: fc.constantFrom("arguments:", "output:", "command:", "output (error):") }),
	fc.record({ text: contentLine }),
);

const entryDocument = fc.array(part, { minLength: 1, maxLength: 12 }).map((parts) => {
	const document: EntryDocument = { lines: [], labels: [], arguments: [] };

	for (const each of parts) {
		if ("label" in each) document.labels.push(document.lines.length);
		document.lines.push("label" in each ? each.label : each.text);
	}

	return document;
});

void describe("search of an entry document skips its labels (review F2)", () => {
	void it("does not report an empty-line match on the arguments: and output: labels", async () => {
		const document: EntryDocument = {
			lines: ["arguments:", "command: echo ok", "output:", "before after"],
			labels: [0, 2],
			arguments: [],
		};

		assert.deepEqual(await hits(document, "^$", { line: 0, char: 0 }), []);
		assert.deepEqual(await hits(document, "^", { line: 0, char: 0 }), [
			{ line: 1, char: 0 },
			{ line: 3, char: 0 },
		]);
	});

	void it("finds exactly the matches in the content runs, at their original positions, from any start", async () => {
		await fc.assert(
			fc.asyncProperty(
				entryDocument,
				fc.constantFrom(...PATTERNS),
				fc.nat(),
				fc.nat(),
				async (document, search, lineSeed, charSeed) => {
					const line = lineSeed % document.lines.length;
					const start = { line, char: charSeed % (document.lines[line].length + 1) };

					assert.deepEqual(await hits(document, search, start), contentHits(document, search, start));
				},
			),
			{ numRuns: 300 },
		);
	});
});
