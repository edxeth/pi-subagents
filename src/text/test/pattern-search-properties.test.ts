import * as fc from "fast-check";
import type { DocPosition } from "../document-pages.ts";
import { documentItems, itemPosition, mayReachBeyondContext, scanItems, startSearchClock } from "../pattern-search.ts";
import { compileSearch } from "../search-pattern.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { searchedWhole } from "../../../test/support/unskipped-search.ts";

const FROZEN_CLOCK = { now: () => 0 };

const BOUNDED = ["a\\nb", "ab", "^b", "a$", "b\\n\\na", "^$", "😀a", "a\\n😀", "(?<=b)a"];

const run = fc.record({ unit: fc.constantFrom("a", "b", "😀"), count: fc.nat(3000) }, { noNullPrototype: true });

const line = fc.array(run, { maxLength: 4 }).map((runs) => runs.map((part) => part.unit.repeat(part.count)).join(""));

const document = fc.array(line, { minLength: 1, maxLength: 10 });

function wholeTextHits(source: string, flags: string, lines: string[], start: DocPosition) {
	const text = lines.join("\n");
	const lineStarts: number[] = [];
	let at = 0;

	for (const each of lines) {
		lineStarts.push(at);
		at += each.length + 1;
	}

	const re = new RegExp(source, flags);
	const hits: DocPosition[] = [];
	re.lastIndex = lineStarts[start.line] + start.char;

	for (let match = re.exec(text); match !== null; match = re.exec(text)) {
		let number = 0;

		while (number + 1 < lineStarts.length && lineStarts[number + 1] <= match.index) number++;
		hits.push({ line: number, char: match.index - lineStarts[number] });

		if (match[0].length === 0) re.lastIndex = match.index + ((text.codePointAt(match.index) ?? 0) > 0xffff ? 2 : 1);
	}

	return hits;
}

void describe("search pieces of a document (plan 3.4, F5)", () => {
	void it("find the same matches as one search of the whole text, from any start, for patterns that stay within the carried context", async () => {
		await fc.assert(
			fc.asyncProperty(
				document,
				fc.constantFrom(...BOUNDED),
				fc.nat(),
				fc.nat(),
				async (lines, search, lineSeed, charSeed) => {
					const compiled = compileSearch(search);

					if (compiled.kind !== "ok") throw new Error(compiled.message);
					assert.equal(mayReachBeyondContext(compiled.pattern), search.includes("(?<="));
					const startLine = lineSeed % lines.length;
					let startChar = charSeed % (lines[startLine].length + 1);

					if (startChar > 0 && /[\udc00-\udfff]/.test(lines[startLine][startChar] ?? "")) startChar++;
					const start = { line: startLine, char: startChar };
					const items = [...documentItems(lines, start)];

					const request = { items, groups: items.map((_, item) => item), firstPerGroup: false, maxHits: 100_000 };

					const scan = await searchedWhole(
						() => scanItems(compiled.pattern, request, startSearchClock(FROZEN_CLOCK)),
						(outcome) => outcome.skipped.length > 0,
					);

					assert.equal(scan.reached.item, items.length, "the search ran to the end");
					assert.deepEqual(
						scan.hits.map((hit) => itemPosition(items[hit.item], hit.index)),
						wholeTextHits(compiled.pattern.source, compiled.pattern.flags, lines, start),
					);
				},
			),
			{ numRuns: 150 },
		);
	});
});
