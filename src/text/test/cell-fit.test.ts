import * as fc from "fast-check";
import { visibleWidth } from "@earendil-works/pi-tui";
import { assert, describe, it } from "../../../test/support/index.ts";
import { cutToCells, fitWithTail } from "../cell-fit.ts";

const SGR_RESET = `${String.fromCharCode(27)}[0m`;

const text = fc
	.array(fc.constantFrom("a", "b", " ", "é", "漢", "😀"), { maxLength: 60 })
	.map((parts) => parts.join(""));

const tail = fc.constantFrom("", " · 0s", " · 12m 40s", " · 999m 59s");

void describe("fitting text into terminal cells", () => {
	void it("never exceeds its cells, keeps a tail that fits whole, and cuts only text that does not fit", () => {
		fc.assert(
			fc.property(text, tail, fc.integer({ min: 1, max: 100 }), (shown, end, cells) => {
				const fitted = fitWithTail(shown, end, cells);

				assert.ok(visibleWidth(fitted) <= cells, `${JSON.stringify(fitted)} is wider than ${cells}`);
				assert.ok(!fitted.includes(SGR_RESET), "a cut leaves no reset that would end a color early");

				if (visibleWidth(end) > cells) return;
				assert.ok(fitted.endsWith(end), `${JSON.stringify(fitted)} lost its tail`);
				const kept = fitted.slice(0, fitted.length - end.length);

				if (visibleWidth(shown) + visibleWidth(end) <= cells) assert.equal(kept, shown);
				else if (visibleWidth(end) === cells) assert.equal(kept, "", "no cell is left for the text");
				else assert.ok(kept.endsWith("…") && shown.startsWith(kept.slice(0, -1)), JSON.stringify(kept));
			}),
		);
	});

	void it("returns text that fits as it is and cuts the rest to its cells", () => {
		fc.assert(
			fc.property(text, fc.integer({ min: 1, max: 100 }), (shown, cells) => {
				const cut = cutToCells(shown, cells);

				assert.ok(visibleWidth(cut) <= cells);
				assert.equal(cut === shown, visibleWidth(shown) <= cells);
			}),
		);
	});
});
