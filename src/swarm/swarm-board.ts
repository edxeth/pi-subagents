import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clip } from "../text/search-pattern.ts";

const BOARD_FILE_NAME = "board.md";

const RESULTS_FOLDER_NAME = "results";

export const RUNNING_STATE = "running";

export const DROPPED_STATE = "dropped";

const ROW_STATES: ReadonlyMap<string, "open" | "finished"> = new Map([
	["todo", "open"],
	[RUNNING_STATE, "open"],
	["done", "finished"],
	["failed", "open"],
	[DROPPED_STATE, "finished"],
]);

export const ROW_STATE_WORDS = [...ROW_STATES.keys()].join(", ");

const TABLE_HEADER = "| # | Task | Files | Waits for | Agent | Child | State | Result |";

const MAX_REQUEST_LENGTH = 100;

const MAX_QUOTED_CHARS = 80;

export interface SwarmPaths {
	boardFile: string;
	resultsFolder: string;
}

function boardTemplate(task: string) {
	// WARNING: A pipe can turn the request into a table header for readBoardProgress.
	const includeRequest = task.length <= MAX_REQUEST_LENGTH && !/[\r\n|]/.test(task);

	return [
		"# Swarm board",
		...(includeRequest ? [`Request: ${task}`] : []),
		`States: ${ROW_STATE_WORDS}. Only the lead edits this file, one row at a time.`,
		"",
		TABLE_HEADER,
		"|---|------|-------|-----------|-------|-------|-------|--------|",
		"",
	].join("\n");
}

export function createSwarmBoard(folder: string, task: string) {
	const paths: SwarmPaths = {
		boardFile: join(folder, BOARD_FILE_NAME),
		resultsFolder: join(folder, RESULTS_FOLDER_NAME),
	};

	mkdirSync(paths.resultsFolder);
	writeFileSync(paths.boardFile, boardTemplate(task), { flag: "wx" });

	return paths;
}

function holdsUnescapedPipe(line: string) {
	return /(?<!\\)\|/.test(line);
}

function tableCells(line: string) {
	const inner = line
		.trim()
		.replace(/^\|/, "")
		.replace(/(?<!\\)\|$/, "");

	return inner.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

function isSeparatorRow(cells: readonly string[]) {
	return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}

function rowState(cell: string) {
	const word =
		cell
			.replace(/[*_`~]/g, "")
			.trim()
			.split(/\s+/)[0]
			?.toLowerCase() ?? "";

	return ROW_STATES.has(word) ? word : undefined;
}

function quoted(text: string) {
	return `"${clip(text, MAX_QUOTED_CHARS)}"`;
}

type BoardProgress =
	| { parsed: false; problems: string[] }
	| { parsed: true; rows: number; finished: boolean; states: string[] };

function readTable(lines: readonly string[]) {
	const headerIndex = lines.findIndex((line) => {
		if (!holdsUnescapedPipe(line)) return false;
		const cells = new Set(tableCells(line).map((cell) => cell.toLowerCase()));

		return cells.has("state");
	});

	if (headerIndex === -1) {
		return {
			parsed: false,
			problems: [`no table with a State column; the header of a new board is ${TABLE_HEADER}`],
		} satisfies BoardProgress;
	}

	const header = tableCells(lines[headerIndex] ?? "");
	const stateColumn = header.findIndex((cell) => cell.toLowerCase() === "state");
	const numberColumn = header.indexOf("#");

	const states: string[] = [];
	const problems: string[] = [];

	// WARNING: Markdown makes the leading pipe optional, so every later line with an unescaped pipe is a row; a skipped row could end the swarm early.
	for (const [index, line] of lines.entries()) {
		if (index <= headerIndex || !holdsUnescapedPipe(line)) continue;
		const cells = tableCells(line);

		if (isSeparatorRow(cells)) continue;

		const number = cells[numberColumn];
		const row = number ? `row ${clip(number, MAX_QUOTED_CHARS)}` : `line ${index + 1}`;

		if (cells.length !== header.length) {
			problems.push(`${row} has ${cells.length} cells, not ${header.length}: ${quoted(line.trim())}`);
			continue;
		}

		const stateCell = cells[stateColumn] ?? "";
		const state = rowState(stateCell);

		if (state) states.push(state);
		else problems.push(`${row} has the unknown state ${quoted(stateCell)}`);
	}

	if (problems.length > 0) return { parsed: false, problems } satisfies BoardProgress;

	const finished = states.length > 0 && states.every((state) => ROW_STATES.get(state) === "finished");

	return { parsed: true, rows: states.length, finished, states } satisfies BoardProgress;
}

export function readBoardProgress(boardFile: string) {
	let text: string;

	try {
		text = readFileSync(boardFile, "utf8");
	} catch (error) {
		return {
			parsed: false,
			problems: [error instanceof Error ? error.message : String(error)],
		} satisfies BoardProgress;
	}

	return readTable(text.split(/\r?\n/)) satisfies BoardProgress;
}

export function countOpenRows(states: readonly string[]) {
	return [...ROW_STATES].flatMap(([open, kind]) => {
		const count = kind === "open" ? states.filter((state) => state === open).length : 0;

		return count > 0 ? [`${count} ${open}`] : [];
	});
}
