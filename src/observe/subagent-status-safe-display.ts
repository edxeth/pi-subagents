import { escapeControl } from "../text/document-pages.ts";
import { shownTitle } from "../jobs/command/job-title.ts";
import type {
	DisplayCall,
	DisplayJob,
	DisplayOutput,
	DisplayRosterRow,
	DisplayStep,
	StatusDisplay,
} from "./subagent-status-display.ts";

export function untrustedText(text: string) {
	return escapeControl(text.replace(/\r(?=\n)/g, ""));
}

export function inlineText(text: string) {
	return untrustedText(text).replace(/\n/g, "\\n").replace(/\t/g, "\\t");
}

// WARNING: name every field and spread none: a field added to a display type then fails to compile until it is escaped here.
type EveryField<T> = { [K in keyof Required<T>]: T[K] };

function safeList(lines: string[]) {
	return lines.map(untrustedText);
}

function safeOptional(text: string | undefined) {
	return text === undefined ? undefined : untrustedText(text);
}

function safeCall(call: DisplayCall) {
	return {
		tool: untrustedText(call.tool),
		code: safeOptional(call.code),
		language: call.language,
		path: safeOptional(call.path),
		text: safeOptional(call.text),
	} satisfies EveryField<DisplayCall>;
}

function safeStep(step: DisplayStep) {
	return {
		number: untrustedText(step.number),
		depth: step.depth,
		call: safeCall(step.call),
		state: step.state,
		note: untrustedText(step.note),
		match: safeOptional(step.match),
	} satisfies EveryField<DisplayStep>;
}

function safeOutput(output: DisplayOutput | undefined) {
	if (output === undefined) return undefined;

	return {
		lines: safeList(output.lines),
		path: safeOptional(output.path),
		more: safeOptional(output.more),
		tail: output.tail,
		cutAt: output.cutAt,
		total: output.total,
	} satisfies EveryField<DisplayOutput>;
}

function safeJob(job: DisplayJob) {
	return {
		id: untrustedText(job.id),
		title: job.title === undefined ? undefined : shownTitle(job.title),
		state: job.state,
		call: safeCall(job.call),
		note: untrustedText(job.note),
		output: job.output === undefined ? undefined : safeList(job.output),
	} satisfies EveryField<DisplayJob>;
}

function safeRow(row: DisplayRosterRow) {
	return {
		name: untrustedText(row.name),
		agent: safeOptional(row.agent),
		path: safeOptional(row.path),
		state: row.state,
		text: untrustedText(row.text),
	} satisfies EveryField<DisplayRosterRow>;
}

type EveryFieldOf<Kind extends StatusDisplay["kind"]> = EveryField<Extract<StatusDisplay, { kind: Kind }>>;

export function safeDisplay(display: StatusDisplay) {
	switch (display.kind) {
		case "roster":
			return {
				kind: display.kind,
				label: untrustedText(display.label),
				rows: display.rows.map(safeRow),
				more: display.more,
				notes: display.notes === undefined ? undefined : safeList(display.notes),
			} satisfies EveryFieldOf<"roster">;
		case "summary":
			return {
				kind: display.kind,
				name: untrustedText(display.name),
				state: display.state,
				headline: untrustedText(display.headline),
				call: display.call === undefined ? undefined : safeCall(display.call),
				output: safeOutput(display.output),
				facts: untrustedText(display.facts),
				reply: safeOptional(display.reply),
				failure: safeOptional(display.failure),
				jobs: display.jobs?.map(safeJob),
			} satisfies EveryFieldOf<"summary">;
		case "steps":
			return {
				kind: display.kind,
				name: untrustedText(display.name),
				search: display.search,
				steps: display.steps.map(safeStep),
				more: safeOptional(display.more),
				notes: safeList(display.notes),
			} satisfies EveryFieldOf<"steps">;
		case "open":
			return {
				kind: display.kind,
				name: untrustedText(display.name),
				title: display.title === undefined ? undefined : shownTitle(display.title),
				step: safeStep(display.step),
				code: display.code === undefined ? undefined : safeCall(display.code),
				codeCutAt: display.codeCutAt,
				args: display.args === undefined ? undefined : safeList(display.args),
				calls: display.calls?.map(safeStep),
				output: safeOutput(display.output),
				notes: display.notes === undefined ? undefined : safeList(display.notes),
				more: safeOptional(display.more),
			} satisfies EveryFieldOf<"open">;
		default:
			return {
				kind: display.kind,
				tone: display.tone,
				text: untrustedText(display.text),
			} satisfies EveryFieldOf<"note">;
	}
}
