import { type CursorPosition, decodeCursor } from "../runtime/history-cursor.ts";
import { parseSteps, type StepRange } from "../runtime/step-range.ts";
import { clip, compileSearch, type SearchPattern } from "../session/search-pattern.ts";

export const MAX_CONTEXT_LINES = 20;

const MAX_SEARCH_CHARS = 1000;

export interface StatusParams {
	who?: string;
	steps?: string;
	search?: string;
	context?: number;
	open?: string;
	cursor?: string;
	export?: boolean;
	detail?: string;
	limit?: number;
}

interface OpenTarget {
	who: string;
	number: string;
	cursor: CursorPosition | undefined;
	pattern: SearchPattern | undefined;
	context: number | undefined;
}

export type StatusRequest =
	| { view: "roster" }
	| { view: "summary"; who: string }
	| {
			view: "list";
			who: string;
			steps: string | undefined;
			range: StepRange | undefined;
			pattern: SearchPattern | undefined;
	  }
	| ({ view: "open" } & OpenTarget)
	| ({ view: "job" } & OpenTarget)
	| { view: "export"; who: string };

type ParsedStatusRequest = { kind: "ok"; request: StatusRequest } | { kind: "error"; message: string };

const VALID_FORMS = [
	"Valid forms of subagent_status, one view per call:",
	"- {}: one line per running member below you",
	"- { who }: the summary of one member: state, the running call in full with its output so far, counts, next calls",
	'- { who, steps: "120-140" | "-20" | "130-" }: one line per step in that range of its history',
	'- { who, search: "<regex>" } or { who, steps, search }: the steps whose text matches; "(?i)" first for any case',
	'- { who, open: "141" }: one step as a line-numbered document (head and tail); sub-numbers like "141.2" name calls inside a script',
	"- { who, open, cursor }: that document from the cursor a previous result gave",
	"- { who, open, search, context?, cursor? }: the matching lines of that document, with context lines around them",
	'- { who, open: "j-3f2a" } (also "job j-3f2a"), with cursor, search and context as above: one of its background jobs, its command and its whole log',
	"- { who, export: true }: write its transcript to a file for a reader subagent",
].join("\n");

const OLD_FORM =
	'subagent_status has no "detail" or "limit" argument any more: detail "status" is { who }, detail "steps" is { who, steps: "-20" }, detail "transcript" is { who, export: true }.';

const KNOWN: ReadonlySet<string> = new Set(["who", "steps", "search", "context", "open", "cursor", "export"]);

const ENTRY_NUMBER = /^\d{1,9}(\.\d{1,9})*$/;

const JOB_ID = /^(?:job )?(j-[0-9a-f]{1,16})$/;

function refuse(message: string) {
	return { kind: "error", message: `${message}\n${VALID_FORMS}` } satisfies ParsedStatusRequest;
}

function given(params: StatusParams) {
	return Object.entries(params)
		.filter(([, value]) => value !== undefined)
		.map(([key]) => key);
}

function searchPattern(search: string | undefined) {
	if (search === undefined) return { kind: "ok", pattern: undefined } satisfies { kind: "ok"; pattern: undefined };

	if (search.length > MAX_SEARCH_CHARS) {
		return {
			kind: "error",
			message: `search is ${search.length} characters long; a pattern has at most ${MAX_SEARCH_CHARS}.`,
		} satisfies { kind: "error"; message: string };
	}

	return compileSearch(search);
}

function openRequest(params: StatusParams, who: string, target: string) {
	const job = JOB_ID.exec(target)?.[1];
	const open = job ?? target;

	if (job === undefined && !ENTRY_NUMBER.test(open))
		return refuse(
			`open takes one step number such as "138" or "141.2", or a job id such as "j-3f2a", not ${JSON.stringify(clip(open))}.`,
		);

	if (params.steps !== undefined) return refuse("steps and open exclude each other: a list or one opened step.");

	if (params.context !== undefined && params.search === undefined)
		return refuse("context needs search: it is the lines shown around each match.");
	const cursor = params.cursor === undefined ? undefined : decodeCursor(params.cursor);

	if (params.cursor !== undefined && !cursor)
		return refuse("cursor is not one this tool gave out: pass the cursor text exactly as a result showed it.");

	if (cursor && cursor.entry !== open) {
		return refuse(`that cursor belongs to "${cursor.entry}", not to "${open}".`);
	}

	const search = searchPattern(params.search);

	if (search.kind === "error") return { kind: "error", message: search.message } satisfies ParsedStatusRequest;

	return {
		kind: "ok",
		request: {
			view: job === undefined ? ("open" as const) : ("job" as const),
			who,
			number: open,
			cursor,
			pattern: search.pattern,
			context: params.context,
		},
	} satisfies ParsedStatusRequest;
}

function listRequest(params: StatusParams, who: string) {
	if (params.cursor !== undefined)
		return refuse("cursor needs open: a list continues with steps, never with a cursor.");

	if (params.context !== undefined) return refuse("context needs open and search.");
	const range = params.steps === undefined ? undefined : parseSteps(params.steps);

	if (params.steps !== undefined && !range) {
		return refuse(
			`steps takes a range like "120-140", "-20" (the last 20) or "130-" (from 130 on), not ${JSON.stringify(clip(params.steps))}.`,
		);
	}

	const search = searchPattern(params.search);

	if (search.kind === "error") return { kind: "error", message: search.message } satisfies ParsedStatusRequest;

	return {
		kind: "ok",
		request: { view: "list", who, steps: params.steps, range, pattern: search.pattern },
	} satisfies ParsedStatusRequest;
}

export function parseStatusRequest(params: StatusParams) {
	const keys = given(params);

	if (keys.includes("detail") || keys.includes("limit")) return refuse(OLD_FORM);
	const unknown = keys.filter((key) => !KNOWN.has(key));

	if (unknown.length > 0)
		return refuse(`Unknown argument ${unknown.map((key) => JSON.stringify(clip(key))).join(", ")}.`);

	if (params.who === undefined) {
		return keys.length === 0
			? ({ kind: "ok", request: { view: "roster" } } satisfies ParsedStatusRequest)
			: refuse(`${keys.join(", ")} need who: name the member to look at.`);
	}

	const who = params.who;
	const others = keys.filter((key) => key !== "who");

	if (params.export !== undefined) {
		if (!params.export || others.length > 1) return refuse("export: true goes alone with who.");

		return { kind: "ok", request: { view: "export", who } } satisfies ParsedStatusRequest;
	}

	if (params.open !== undefined) return openRequest(params, who, params.open);

	if (params.steps !== undefined || params.search !== undefined) return listRequest(params, who);

	if (others.length > 0) return refuse(`${others.join(", ")} need open.`);

	return { kind: "ok", request: { view: "summary", who } } satisfies ParsedStatusRequest;
}
