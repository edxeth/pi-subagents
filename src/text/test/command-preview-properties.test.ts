import * as fc from "fast-check";
import { commandPreview } from "../command-preview.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

// oxlint-disable-next-line no-control-regex -- control and direction characters are what a preview must not hold
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const command = fc.oneof(
	fc.string({ unit: "binary", maxLength: 400, size: "max" }),
	fc.string({
		unit: fc.constantFrom("\u001b[31m", "\u001b]0;x\u0007", "\u202e", "\u009b", "\n", "\t", "\u{1f600}", "é", "a", " "),
		maxLength: 200,
		size: "max",
	}),
);

void describe("a command preview of a child's command, for any command and limit (review F4, F14)", () => {
	void it("is cut to its limit in characters, holds no control or direction character and no lone surrogate", () => {
		fc.assert(
			fc.property(command, fc.integer({ min: 1, max: 200 }), (text, limit) => {
				const preview = commandPreview(text, limit);

				assert.ok(Array.from(preview).length <= limit, preview);
				assert.doesNotMatch(preview, UNSAFE);
				assert.doesNotMatch(preview, LONE_SURROGATE, JSON.stringify(preview));
			}),
		);
	});

	void it("cuts only a preview that does not fit, and marks the cut", () => {
		fc.assert(
			fc.property(
				fc.string({ unit: "grapheme-ascii", maxLength: 300, size: "max" }),
				fc.integer({ min: 2, max: 200 }),
				(text, limit) => {
					const line = text.replace(/\s+/g, " ").trim();
					const preview = commandPreview(text, limit);

					if (line.length <= limit) assert.equal(preview, line);
					else {
						assert.ok(preview.endsWith("…"));
						assert.ok(line.startsWith(preview.slice(0, -1)));
					}
				},
			),
		);
	});
});
