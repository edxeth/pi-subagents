import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SwarmPaths } from "./swarm-instructions.ts";

const BOARD_FILE_NAME = "board.md";

const RESULTS_FOLDER_NAME = "results";

const ROW_STATES = new Set(["todo", "running", "done", "failed", "dropped"]);

const FINISHED_STATES = new Set(["done", "dropped"]);

const MAX_REQUEST_LENGTH = 100;

function boardTemplate(task: string) {
	// WARNING: A pipe can turn the request into a table header for readBoardProgress.
	const includeRequest = task.length <= MAX_REQUEST_LENGTH && !/[\r\n|]/.test(task);

	return [
		"# Swarm board",
		...(includeRequest ? [`Request: ${task}`] : []),
		"States: todo, running, done, failed, dropped. Only the lead edits this file, one row at a time.",
		"",
		"| # | Task | Files | Waits for | Agent | Child | State | Result |",
		"|---|------|-------|-----------|-------|-------|-------|--------|",
		"",
	].join("\n");
}

function highestSwarmNumber(swarmRoot: string) {
	let highest = 0;

	for (const name of readdirSync(swarmRoot)) {
		if (/^[1-9]\d*$/.test(name)) highest = Math.max(highest, Number(name));
	}

	return highest;
}

function claimSwarmFolder(swarmRoot: string) {
	mkdirSync(swarmRoot, { recursive: true });

	for (;;) {
		const folder = join(swarmRoot, String(highestSwarmNumber(swarmRoot) + 1));

		try {
			mkdirSync(folder);

			return folder;
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
		}
	}
}

export function createSwarmBoard(swarmRoot: string, task: string) {
	const folder = claimSwarmFolder(swarmRoot);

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

type BoardProgress =
	| { parsed: false; reason: string }
	| { parsed: true; rows: number; finished: boolean; states: string[] };

function readTable(lines: readonly string[]) {
	const headerIndex = lines.findIndex((line) => {
		if (!holdsUnescapedPipe(line)) return false;
		const cells = new Set(tableCells(line).map((cell) => cell.toLowerCase()));

		return cells.has("state");
	});

	if (headerIndex === -1) return { parsed: false, reason: "no table with a State column" } satisfies BoardProgress;
	const header = tableCells(lines[headerIndex] ?? "");
	const stateColumn = header.findIndex((cell) => cell.toLowerCase() === "state");

	const states: string[] = [];

	// WARNING: Markdown makes the leading pipe optional, so every later line with an unescaped pipe is a row; a skipped row could end the swarm early.
	for (const line of lines.slice(headerIndex + 1)) {
		if (!holdsUnescapedPipe(line)) continue;
		const cells = tableCells(line);

		if (isSeparatorRow(cells)) continue;

		if (cells.length !== header.length) {
			return {
				parsed: false,
				reason: `a row has ${cells.length} cells, not ${header.length}`,
			} satisfies BoardProgress;
		}

		const state = rowState(cells[stateColumn] ?? "");

		if (!state) return { parsed: false, reason: "a row has an unknown state" } satisfies BoardProgress;
		states.push(state);
	}

	const finished = states.length > 0 && states.every((state) => FINISHED_STATES.has(state));

	return { parsed: true, rows: states.length, finished, states } satisfies BoardProgress;
}

export function readBoardProgress(boardFile: string) {
	let text: string;

	try {
		text = readFileSync(boardFile, "utf8");
	} catch (error) {
		return { parsed: false, reason: error instanceof Error ? error.message : String(error) } satisfies BoardProgress;
	}

	return readTable(text.split(/\r?\n/)) satisfies BoardProgress;
}
