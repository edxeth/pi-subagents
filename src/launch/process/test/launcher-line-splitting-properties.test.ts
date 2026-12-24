import * as fc from "fast-check";
import { assert, describe, it } from "../../../../test/support/index.ts";
import { createLineSplitter } from "../launcher-link.ts";

const MAX = 8;

const lineText = fc.oneof(
	fc.string({ unit: fc.constantFrom("a", "é", "x", " "), maxLength: MAX }),
	fc.string({ unit: fc.constantFrom("a", "é"), minLength: MAX + 1, maxLength: MAX + 4 }),
);

const stream = fc.record({
	lines: fc.array(lineText, { maxLength: 6 }),
	tail: lineText,
});

function expectedSplit(lines: readonly string[], tail: string) {
	const tooLong = lines.findIndex((line) => line.length > MAX);

	if (tooLong !== -1) return { lines: lines.slice(0, tooLong), overflow: true };

	return { lines: [...lines], overflow: tail.length > MAX };
}

function cutPoints(text: string) {
	return fc.uniqueArray(fc.integer({ min: 1, max: Math.max(1, text.length - 1) }), { maxLength: 6 });
}

function split(text: string, cuts: readonly number[]) {
	const points = [0, ...cuts.filter((cut) => cut < text.length).toSorted((a, b) => a - b), text.length];
	const splitter = createLineSplitter(MAX);
	const lines: string[] = [];
	let overflow = false;

	for (let index = 1; index < points.length && !overflow; index++) {
		const result = splitter.push(text.slice(points[index - 1], points[index]));
		lines.push(...result.lines);
		overflow = result.overflow;
	}

	return { lines, overflow };
}

void describe("launcher link line splitting", () => {
	void it("yields the same lines and the same overflow verdict however the stream is cut into chunks", () => {
		fc.assert(
			fc.property(
				stream.chain(({ lines, tail }) => {
					const text = lines.map((line) => `${line}\n`).join("") + tail;

					return fc.tuple(fc.constant({ lines, tail, text }), cutPoints(text));
				}),
				([{ lines, tail, text }, cuts]) => {
					assert.deepEqual(split(text, cuts), expectedSplit(lines, tail));
				},
			),
		);
	});
});
