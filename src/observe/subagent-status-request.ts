import { type Static, Type } from "typebox";
import { JOB_ID } from "../child-state/recorded-ids.ts";
import { type CursorPosition, decodeCursor } from "../text/history-cursor.ts";
import { SUBAGENT_STATUS_TOOL_NAME } from "../tools/tool-names.ts";
import { parseSteps, type StepRange } from "./history/child-history-list.ts";
import { clip, compileSearch, IGNORE_CASE_PREFIX, type SearchPattern } from "../text/search-pattern.ts";

const MAX_CONTEXT_LINES = 20;

const MAX_SEARCH_CHARS = 1000;

export const StatusSchema = Type.Object({
	who: Type.Optional(
		Type.String({
			description:
				"One member below you: a child, a grandchild or deeper, by id, tree path (root/lead/fixer) or unique name. Omit for one line per running member below you.",
		}),
	),
	steps: Type.Optional(
		Type.String({
			description:
				'With who: list steps of its history: "120-140", "-20" (the last 20) or "130-" (from 130 on). Excludes open.',
		}),
	),
	search: Type.Optional(
		Type.String({
			description: `With who: a JavaScript regular expression; "${IGNORE_CASE_PREFIX}" first for any case. Alone or with steps it lists the matching steps of its session (abandoned branches included), never the log of a job; with open (a step or a job) it shows the matching lines.`,
		}),
	),
	context: Type.Optional(
		Type.Integer({
			minimum: 0,
			maximum: MAX_CONTEXT_LINES,
			description: `With open and search: lines shown before and after each matching line, at most ${MAX_CONTEXT_LINES}.`,
		}),
	),
	open: Type.Optional(
		Type.String({
			description:
				'With who: one step number from a list or summary, such as "138", or "141.2" for a call inside a script, or a background job id from its summary, such as "j-3f2a". Shows that step, or that job\'s command and whole log, as one line-numbered document.',
		}),
	),
	cursor: Type.Optional(
		Type.String({ description: "With open: the cursor a previous result gave, to read on from there." }),
	),
	export: Type.Optional(
		Type.Boolean({
			description:
				"With who alone: write its transcript to a file and return the path, to hand a long read to a reader subagent.",
		}),
	),
});

interface RetiredArguments {
	detail?: string;
	limit?: number;
}

export type StatusParams = Static<typeof StatusSchema> & RetiredArguments;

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

interface ViewText {
	forms: readonly string[];
	inDescription?: string;
}

const VIEWS: Record<StatusRequest["view"], ViewText> = {
	roster: {
		forms: ["{}: one line per running member below you"],
		inDescription: "the roster of members below you (no arguments)",
	},
	summary: {
		forms: [
			"{ who }: the summary of one member: state, the running call in full with its output so far, counts, next calls",
		],
		inDescription: "one member's summary (who)",
	},
	list: {
		forms: [
			'{ who, steps: "120-140" | "-20" | "130-" }: one line per step in that range of its history',
			`{ who, search: "<regex>" } or { who, steps, search }: the steps whose text matches; "${IGNORE_CASE_PREFIX}" first for any case`,
		],
		inDescription: "a list of its steps (who with steps and/or search)",
	},
	open: {
		forms: [
			'{ who, open: "141" }: one step as a line-numbered document (head and tail); sub-numbers like "141.2" name calls inside a script',
			"{ who, open, cursor }: that document from the cursor a previous result gave",
			"{ who, open, search, context?, cursor? }: the matching lines of that document, with context lines around them",
		],
		inDescription: "one step or background job opened in full (who with open, then cursor or search)",
	},
	job: {
		forms: [
			'{ who, open: "j-3f2a" } (also "job j-3f2a"), with cursor, search and context as above: one of its background jobs, its command and its whole log',
		],
	},
	export: { forms: ["{ who, export: true }: write its transcript to a file for a reader subagent"] },
};

const VALID_FORMS = [
	`Valid forms of ${SUBAGENT_STATUS_TOOL_NAME}, one view per call:`,
	...Object.values(VIEWS).flatMap((view) => view.forms.map((form) => `- ${form}`)),
].join("\n");

const DESCRIBED_VIEWS = Object.values(VIEWS).flatMap((view) => view.inDescription ?? []);

export const VIEWS_DESCRIPTION = `One view per call: ${DESCRIBED_VIEWS.slice(0, -1).join(", ")}, or ${DESCRIBED_VIEWS.at(-1)}.`;

const OLD_FORM = `${SUBAGENT_STATUS_TOOL_NAME} has no "detail" or "limit" argument any more: detail "status" is { who }, detail "steps" is { who, steps: "-20" }, detail "transcript" is { who, export: true }.`;

const KNOWN: ReadonlySet<string> = new Set(Object.keys(StatusSchema.properties));

const ENTRY_NUMBER = /^\d{1,9}(\.\d{1,9})*$/;

const JOB_TARGET = /^(?:job )?(j-.*)$/s;

// WARNING: the id is not checked here: a call row shows it while the arguments still stream in.
export function namedJob(target: string) {
	return JOB_TARGET.exec(target)?.[1];
}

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
	const job = namedJob(target);
	const open = job ?? target;

	if (job === undefined ? !ENTRY_NUMBER.test(target) : !JOB_ID.test(job))
		return refuse(
			`open takes one step number such as "138" or "141.2", or a job id such as "j-3f2a", not ${JSON.stringify(clip(target))}.`,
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
