import * as fc from "fast-check";
import { assert, describe, it } from "../../../../test/support/index.ts";
import { TAB } from "../../../observe/subagent-status-paint.ts";
import { terminalLogLine, terminalShownLine } from "../terminal-log-text.ts";

const ESC = "\u001b";

// oxlint-disable-next-line no-control-regex -- control characters are what it looks for
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

const printable = fc.string({ unit: fc.constantFrom("a", "Z", "7", " ", "\\", "é", "漢", "👾", "\t", "[", "]", ";") });

const sequence = fc.constantFrom(
	`${ESC}[31m`,
	`${ESC}[0m`,
	`${ESC}[2J`,
	"\u009b1;2H",
	`${ESC}]8;;https://x${ESC}\\`,
	`${ESC}]52;c;cHduZWQ=\u0007`,
	`${ESC}]0;title\u009c`,
	"\u009dlabel\u009c",
	`${ESC}Pq#0;2${ESC}\\`,
	"\u0090data\u009c",
	`${ESC}(B`,
	`${ESC}=`,
);

const anyText = fc.string({
	unit: fc.oneof(
		fc.integer({ min: 0, max: 0x2ff }).map((code) => String.fromCodePoint(code)),
		fc.constantFrom("👾", "🇨🇦", "\u0301"),
	),
});

void describe("terminal log line", () => {
	void it("keeps the printable text around escape sequences, 7-bit or 8-bit, in order", () => {
		fc.assert(
			fc.property(fc.array(fc.tuple(printable, sequence)), printable, (pairs, last) => {
				const raw = pairs.map(([text, escape]) => `${text}${escape}`).join("") + last;
				const kept = (pairs.map(([text]) => text).join("") + last).replace(/\t/g, TAB);

				assert.equal(terminalLogLine(raw), kept);
			}),
		);
	});

	void it("lets no control character through for any input", () => {
		fc.assert(
			fc.property(anyText, (raw) => {
				assert.equal(CONTROL.test(terminalLogLine(raw)), false);
			}),
		);
	});

	void it("cleans once: cleaning a cleaned line changes nothing", () => {
		fc.assert(
			fc.property(anyText, (raw) => {
				const once = terminalLogLine(raw);

				assert.equal(terminalLogLine(once), once);
			}),
		);
	});

	void it("shows a line the model read cleaned as it shows the raw line, and cleaning a shown line again changes nothing", () => {
		fc.assert(
			fc.property(anyText, (raw) => {
				const shown = terminalShownLine(raw);

				assert.equal(terminalLogLine(shown), terminalLogLine(raw));
				assert.equal(terminalShownLine(shown), shown);
			}),
		);
		assert.equal(terminalShownLine(`${ESC}\u009b1m[31mred`), "[31mred", "a stray escape before a sequence forms none");
	});

	void it("keeps the text after a C1 string terminator and resolves carriage returns", () => {
		assert.equal(terminalLogLine(`A${ESC}]label\u009cB`), "AB");
		assert.equal(terminalLogLine("A\u009dlabel\u009cB"), "AB");
		assert.equal(terminalLogLine("10%\r50%\r100%\r"), "100%");
		assert.equal(terminalLogLine("a\u0007b"), "a\\u0007b");
	});
});
