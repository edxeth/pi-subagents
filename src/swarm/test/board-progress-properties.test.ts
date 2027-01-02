import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { readBoardProgress } from "../swarm-board.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

const KNOWN_STATES = ["todo", "running", "done", "failed", "dropped"] as const;

const FINISHED = new Set<string>(["done", "dropped"]);

type Row =
	| { kind: "good"; state: (typeof KNOWN_STATES)[number]; stateCell: string; others: string[] }
	| { kind: "unknown-state"; stateCell: string; others: string[] }
	| { kind: "wrong-count"; cells: string[] };

interface Table {
	header: string[];
	headerLeadingPipe: boolean;
	stateColumn: number;
	separator: boolean;
	rows: Array<{ row: Row; leadingPipe: boolean; trailingPipe: boolean; noiseAfter: string[] }>;
	noiseBefore: string[];
}

const word = fc.stringMatching(/^[a-z]{1,6}$/);

const noise = fc.string({ maxLength: 20 }).map((text) => text.replace(/[|\r\n]/g, ""));

const knownStateCell = fc
	.tuple(fc.constantFrom(...KNOWN_STATES), fc.constantFrom("plain", "bold", "note", "upper"))
	.map(([state, form]) => {
		const cell =
			form === "bold"
				? `**${state}**`
				: form === "note"
					? `${state} (see log)`
					: form === "upper"
						? state.toUpperCase()
						: state;

		return { state, cell };
	});

const unknownStateCell = fc.constantFrom("pending", "blocked", "ok", "later", "finished", "doing", "done-ish");

const table: fc.Arbitrary<Table> = fc
	.record({
		others: fc.uniqueArray(fc.constantFrom("#", "Task", "Files", "Agent", "Child", "Result"), {
			minLength: 1,
			maxLength: 5,
		}),
		stateAt: fc.nat(),
		stateName: fc.constantFrom("State", "state", "STATE"),
		separator: fc.boolean(),
		headerLeadingPipe: fc.boolean(),
		noiseBefore: fc.array(noise, { maxLength: 3 }),
		rowSeeds: fc.array(
			fc.record({
				kind: fc.constantFrom("good", "good", "good", "unknown-state", "wrong-count"),
				known: knownStateCell,
				unknown: unknownStateCell,
				cells: fc.array(word, { minLength: 8, maxLength: 8 }),
				delta: fc.constantFrom(-2, -1, 1, 2),
				leadingPipe: fc.boolean(),
				trailingPipe: fc.boolean(),
				noiseAfter: fc.array(noise, { maxLength: 2 }),
			}),
			{ maxLength: 6 },
		),
	})
	.map(({ others, stateAt, stateName, separator, headerLeadingPipe, noiseBefore, rowSeeds }) => {
		const stateColumn = stateAt % (others.length + 1);
		const header = [...others.slice(0, stateColumn), stateName, ...others.slice(stateColumn)];

		const rows = rowSeeds.map((seed) => {
			const otherCells = seed.cells.slice(0, header.length - 1);

			const row: Row =
				seed.kind === "good"
					? { kind: "good", state: seed.known.state, stateCell: seed.known.cell, others: otherCells }
					: seed.kind === "unknown-state"
						? { kind: "unknown-state", stateCell: seed.unknown, others: otherCells }
						: { kind: "wrong-count", cells: seed.cells.slice(0, Math.max(1, header.length + seed.delta)) };

			if (row.kind === "wrong-count" && row.cells.length === header.length) row.cells.push("extra");
			const oneCellWithoutPipe = row.kind === "wrong-count" && row.cells.length === 1 && !seed.trailingPipe;
			const leadingPipe = seed.leadingPipe || oneCellWithoutPipe;

			return { row, leadingPipe, trailingPipe: seed.trailingPipe, noiseAfter: seed.noiseAfter };
		});

		return { header, headerLeadingPipe, stateColumn, separator, rows, noiseBefore };
	});

function rowCells(row: Row, stateColumn: number) {
	if (row.kind === "wrong-count") return row.cells;

	return [...row.others.slice(0, stateColumn), row.stateCell, ...row.others.slice(stateColumn)];
}

function line(cells: readonly string[], leadingPipe: boolean, trailingPipe: boolean) {
	return `${leadingPipe ? "| " : ""}${cells.join(" | ")}${trailingPipe ? " |" : ""}`;
}

function render(board: Table) {
	return [
		...board.noiseBefore,
		line(board.header, board.headerLeadingPipe, true),
		...(board.separator
			? [
					line(
						board.header.map(() => "---"),
						false,
						false,
					),
				]
			: []),
		...board.rows.flatMap(({ row, leadingPipe, trailingPipe, noiseAfter }) => [
			line(rowCells(row, board.stateColumn), leadingPipe, trailingPipe),
			...noiseAfter,
		]),
	].join("\n");
}

void describe("reading the swarm board", () => {
	void it("is finished exactly when every row is done or dropped, reads each row's state in order, and names each malformed row once", (t) => {
		const dir = mkdtempSync(join(tmpdir(), "swarm-board-properties-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const boardFile = join(dir, "board.md");

		fc.assert(
			fc.property(table, (board) => {
				writeFileSync(boardFile, render(board));
				const progress = readBoardProgress(boardFile);

				const malformed = board.rows.filter(({ row }) => row.kind !== "good").length;

				if (malformed > 0) {
					assert.ok(!progress.parsed, JSON.stringify(progress));
					assert.equal(progress.problems.length, malformed, JSON.stringify(progress));

					return;
				}

				const states = board.rows.map(({ row }) => (row.kind === "good" ? row.state : ""));

				assert.deepEqual(progress, {
					parsed: true,
					rows: states.length,
					finished: states.length > 0 && states.every((state) => FINISHED.has(state)),
					states,
				});
			}),
		);
	});
});
