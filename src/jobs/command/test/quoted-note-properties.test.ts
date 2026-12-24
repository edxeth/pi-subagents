import * as fc from "fast-check";
import { NOTE_BYTES, quotedNote } from "../moved-call-text.ts";
import { assert, describe, it } from "../../../../test/support/index.ts";

// oxlint-disable-next-line no-control-regex -- control and direction characters are what the quote must not hold
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

const UNESCAPES = new Map([
	["\\\\", "\\"],
	['\\"', '"'],
	["\\n", "\n"],
	["\\r", "\r"],
	["\\t", "\t"],
]);

function unescape(quoted: string) {
	return quoted.replace(/\\(?:[\\"nrt]|u[0-9a-f]{4})/g, (escape) =>
		escape.startsWith("\\u")
			? String.fromCharCode(Number.parseInt(escape.slice(2), 16))
			: (UNESCAPES.get(escape) ?? escape),
	);
}

function parts(shown: string) {
	const end = shown.lastIndexOf('"');

	return { quoted: shown.slice(1, end), after: shown.slice(end + 1) };
}

const anyNote = fc.oneof(
	fc.string({ unit: "binary", maxLength: 700, size: "max" }),
	fc.string({
		unit: fc.constantFrom("é", "\u{1f600}", "\n", '"', "\\", "\u202e", "\u001b", "a"),
		maxLength: 600,
		size: "max",
	}),
);

void describe("the quoted note of a moved call, for any text (review F14)", () => {
	void it("keeps the quote closed and free of control and direction characters", () => {
		fc.assert(
			fc.property(anyNote, (text) => {
				const shown = quotedNote(text);
				const { quoted } = parts(shown);

				assert.ok(shown.startsWith('"'));
				assert.doesNotMatch(quoted, UNSAFE);
				assert.doesNotMatch(quoted.replace(/\\[\\"]/g, ""), /"/, "every quote inside is escaped");
			}),
		);
	});

	void it("holds the note's head within the byte cap, cut only between characters, and says when it cut", () => {
		fc.assert(
			fc.property(anyNote, (text) => {
				const shown = quotedNote(text);
				const { quoted, after } = parts(shown);
				const head = unescape(quoted);

				assert.ok(text.startsWith(head), "the head is the note's start");
				assert.ok(Buffer.byteLength(head, "utf8") <= NOTE_BYTES);

				if (Buffer.byteLength(text, "utf8") <= NOTE_BYTES) {
					assert.equal(head, text);
					assert.equal(after, "");

					return;
				}

				assert.match(after, /cut at 500 bytes; the whole note follows as a message/);
				const next = text.codePointAt(head.length) ?? 0;

				assert.ok(next < 0xdc00 || next > 0xdfff || !/[\ud800-\udbff]$/.test(head), "no surrogate pair is split");
				const nextSize = Buffer.byteLength(String.fromCodePoint(next), "utf8");

				assert.ok(Buffer.byteLength(head, "utf8") + nextSize > NOTE_BYTES, "the cut keeps every character that fits");
			}),
		);
	});
});
