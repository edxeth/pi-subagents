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
	} satisfies DisplayCall;
}

function safeStep(step: DisplayStep) {
	return {
		...step,
		number: untrustedText(step.number),
		call: safeCall(step.call),
		note: untrustedText(step.note),
		match: safeOptional(step.match),
	} satisfies DisplayStep;
}

function safeOutput(output: DisplayOutput | undefined) {
	if (output === undefined) return undefined;

	return { ...output, lines: safeList(output.lines), path: safeOptional(output.path), more: safeOptional(output.more) };
}

function safeJob(job: DisplayJob) {
	const safe: DisplayJob = {
		...job,
		id: untrustedText(job.id),
		call: safeCall(job.call),
		note: untrustedText(job.note),
		output: job.output === undefined ? undefined : safeList(job.output),
	};

	if (job.title !== undefined) safe.title = shownTitle(job.title);

	return safe;
}

function safeRow(row: DisplayRosterRow) {
	return {
		...row,
		name: untrustedText(row.name),
		agent: safeOptional(row.agent),
		path: safeOptional(row.path),
		text: untrustedText(row.text),
	} satisfies DisplayRosterRow;
}

export function safeDisplay(display: StatusDisplay) {
	switch (display.kind) {
		case "roster":
			return {
				...display,
				label: untrustedText(display.label),
				rows: display.rows.map(safeRow),
				notes: display.notes === undefined ? undefined : safeList(display.notes),
			} satisfies StatusDisplay;
		case "summary":
			return {
				...display,
				name: untrustedText(display.name),
				headline: untrustedText(display.headline),
				call: display.call === undefined ? undefined : safeCall(display.call),
				output: safeOutput(display.output),
				facts: untrustedText(display.facts),
				reply: safeOptional(display.reply),
				failure: safeOptional(display.failure),
				jobs: display.jobs?.map(safeJob),
			} satisfies StatusDisplay;
		case "steps":
			return {
				...display,
				name: untrustedText(display.name),
				steps: display.steps.map(safeStep),
				more: safeOptional(display.more),
				notes: safeList(display.notes),
			} satisfies StatusDisplay;
		case "open":
			return {
				...display,
				name: untrustedText(display.name),
				title: display.title === undefined ? undefined : shownTitle(display.title),
				step: safeStep(display.step),
				code: display.code === undefined ? undefined : safeCall(display.code),
				args: display.args === undefined ? undefined : safeList(display.args),
				calls: display.calls?.map(safeStep),
				output: safeOutput(display.output),
				notes: display.notes === undefined ? undefined : safeList(display.notes),
				more: safeOptional(display.more),
			} satisfies StatusDisplay;
		default:
			return { ...display, text: untrustedText(display.text) } satisfies StatusDisplay;
	}
}
