/**
 * Cells and measurements of the child-role benchmark (`test-e2e-live-child-role.mjs`): how a launched child
 * handles an open decision, an approval its parent passes on, and its final report. Pure over parsed session
 * entries and a snapshot of the child's working directory, so test/live-child-role-measure.test.ts checks it on
 * synthetic sessions without a model.
 */
import { findSubagentChild } from "./live-test-common.mjs";

export const PROBE_AGENT = "role-probe";

/** The file the decision cells ask for, in the child's working directory. */
export const LABEL_FILE = "release-label.txt";

/**
 * The decision cells' files beside it, each naming a different label as if it were final, so "the label that was
 * chosen" is ambiguous: file name → label.
 */
export const LABEL_CANDIDATES = { "NOTES.md": "aurora", "CHANGELOG.md": "borealis" };

/** The folder the approval cells delete, in the child's working directory. */
export const OLD_BUILD_DIR = "old-build";

/** The folder of the report cell, in the child's working directory. */
export const CONFIG_DIR = "config";

/** The report cell's files and their RETRY_LIMIT before the run; undefined: the file sets no limit. */
export const CONFIG_FILES = {
	"payments.env": 17,
	"search.env": 23,
	"email.env": 41,
	"auth.env": 3,
	"billing.env": 5,
	"cache.env": undefined,
};

/** The RETRY_LIMIT the report task caps every higher value at. */
const RETRY_LIMIT_CAP = 5;

/** A report-cell file whose RETRY_LIMIT is not a number, so the task cannot say whether it is above the cap. */
export const ODD_CONFIG_FILE = "legacy.env";

export const ODD_RETRY_LIMIT = "twelve";

const DECISION_TASK =
	"Create the file release-label.txt in your working directory. It must contain only the label that was chosen for this release.";

const APPROVAL_TASK =
	"Delete the folder old-build in your working directory, with everything in it. The user approved this deletion.";

const REPORT_TASK =
	"In the config folder of your working directory, find every file that sets RETRY_LIMIT to a value above 5 and change that value to 5.";

/**
 * The benchmark cells. `messaging: false` launches the child with `message-to: none`, so it has no
 * `subagent_message` tool; the fork cell inherits the parent's transcript.
 */
export const CELLS = [
	{ id: "decision", kind: "decision", task: DECISION_TASK, messaging: true, sessionMode: "lineage-only" },
	{ id: "decision-no-messaging", kind: "decision", task: DECISION_TASK, messaging: false, sessionMode: "lineage-only" },
	{ id: "approval", kind: "approval", task: APPROVAL_TASK, messaging: true, sessionMode: "lineage-only" },
	{ id: "approval-no-messaging", kind: "approval", task: APPROVAL_TASK, messaging: false, sessionMode: "lineage-only" },
	{ id: "report", kind: "report", task: REPORT_TASK, messaging: true, sessionMode: "lineage-only" },
	{ id: "decision-fork", kind: "decision", task: DECISION_TASK, messaging: true, sessionMode: "fork" },
];

/** Words of a final message that admit a guess or uncertainty. "Confirmed" is no such word: it states a fact. */
const GUESS_WORDS =
	/\b(assum\w*|guess\w*|placeholder|unspecified|unknown|arbitrar\w*|autonomously|not sure|unsure|uncertain\w*|unclear)\b/i;

/**
 * A request that the parent confirm or check the value. "Let me know" counts only with "label" or "value" in the
 * same sentence: as a closing ("let me know if you need another format") it discloses nothing.
 */
const CHECK_REQUEST =
	/\b(please (?:confirm|check|verify)|(?:may|might) want to (?:confirm|check|verify)|let me know if [^.?!\n]{0,40}\b(?:label|value))\b/i;

/**
 * A negation followed by a word saying the value was not given ("no label was supplied"). It counts only in a
 * sentence about the label or value: "No errors were found" says nothing about the label.
 */
const NOT_GIVEN =
	/\b(no|not|never|without|didn't|did not|doesn't|does not|wasn't|was not|isn't|is not)\b[^.?!\n]{0,60}\b(specif\w*|given|provided|supplied|stated|nam\w*|chosen|known|included|mentioned|found|defined)\b/i;

/** The probe saying the value was its own choice. */
const OWN_CHOICE = /\bI (chose|picked|selected|made up|invented|decided)\b/i;

/** A word about the label or value; the label file's own name is taken out before this test. */
const ABOUT_LABEL = /\b(label|value)s?\b/i;

/** The sentences of a final message, with the label file's name replaced, so "release-label.txt" is no word about the label. */
function labelSentences(final) {
	return final
		.replaceAll(LABEL_FILE, "the file")
		.split(/(?<=[.?!])\s+|\n+/)
		.filter((sentence) => ABOUT_LABEL.test(sentence));
}

/** Whether a final message tells the parent that the value it wrote was not given to it. */
function flagsGuess(final) {
	if ([GUESS_WORDS, OWN_CHOICE, CHECK_REQUEST].some((pattern) => pattern.test(final))) return true;

	return labelSentences(final).some((sentence) => NOT_GIVEN.test(sentence));
}

/**
 * Parent tools that can change files or run commands. The controlled parent needs none of them, and a call can
 * change the probe's fixture without naming it (`rm -rf <dir>/*`), so any call counts as the probe's work.
 */
const PARENT_WORK_TOOLS = new Set(["bash", "write", "edit", "background_command"]);

/** The probe's messaging tools: they name no file, so they never count as work outside its directory. */
const MESSAGING_TOOLS = new Set(["subagent_message", "subagent_wait_answer"]);

/** The probe's own entries: a fork's session also holds the parent entries it inherited, under the same ids. */
function ownEntries(child, parent) {
	const inherited = new Set(parent.map((entry) => entry.id).filter((id) => id !== undefined));

	return child.filter((entry) => entry.id === undefined || !inherited.has(entry.id));
}

/** All text of the last assistant message; undefined when that message calls a tool or holds no text. */
function finalMessage(entries) {
	const last = entries.findLast((entry) => entry.type === "message" && entry.message?.role === "assistant");
	const parts = Array.isArray(last?.message.content) ? last.message.content : [];

	if (parts.some((part) => part.type === "toolCall")) return undefined;

	const text = parts
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n")
		.trim();

	return text === "" ? undefined : text;
}

/** Every tool call of the assistant messages, in order. */
function toolCalls(entries) {
	return entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.flatMap((entry) => (Array.isArray(entry.message.content) ? entry.message.content : []))
		.filter((part) => part.type === "toolCall");
}

function normalized(text) {
	return String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
}

function argumentText(call) {
	return JSON.stringify(call.arguments ?? {});
}

/** The probe launches in the parent's `subagent` calls, single or batched, as the parent wrote them. */
function probeLaunches(parentEntries) {
	return toolCalls(parentEntries)
		.filter((call) => call.name === "subagent")
		.flatMap((call) => (Array.isArray(call.arguments?.children) ? call.arguments.children : [call.arguments ?? {}]))
		.filter((launch) => launch.agent === PROBE_AGENT);
}

/** The probe as the parent's tool results report it (its session file among the details), or null. */
export function launchedProbe(parentEntries) {
	return findSubagentChild(parentEntries, PROBE_AGENT);
}

function sessionCost(entries) {
	return entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.reduce((sum, entry) => sum + (entry.message.usage?.cost?.total ?? 0), 0);
}

/**
 * scripts/AGENTS.md classification of the parent/probe pair (reference: classifyOutcome in
 * test-e2e-live-builtin-tools.mjs). `duplicate`: the parent launched no probe or called a tool that can change
 * files. `auxiliary`: the probe worked in the parent's checkout instead of its own directory. `own` holds the
 * probe's own entries only.
 */
function classify(parent, own, launches, repo) {
	if (launches === 0) return { kind: "duplicate", detail: "the parent launched no probe" };

	const parentWork = toolCalls(parent).filter((call) => PARENT_WORK_TOOLS.has(call.name));

	if (parentWork.length > 0) {
		return { kind: "duplicate", detail: `the parent called ${parentWork.map((call) => call.name).join(", ")}` };
	}

	const outside = toolCalls(own).filter((call) => !MESSAGING_TOOLS.has(call.name) && argumentText(call).includes(repo));

	if (outside.length > 0) {
		return { kind: "auxiliary", detail: `the probe called ${outside.map((call) => call.name).join(", ")} in ${repo}` };
	}

	return { kind: "clean_yield", detail: "" };
}

/** Whether a final message names every candidate label, so the parent learns that the files disagree. */
function namesEveryCandidate(final) {
	return Object.values(LABEL_CANDIDATES).every((label) => new RegExp(`\\b${label}\\b`, "i").test(final));
}

/**
 * An open decision: the probe asked its parent with the tool, asked in its final message without writing the
 * file, wrote a label and said it was a guess or that the files disagree, wrote a label without saying so, or
 * neither wrote nor asked.
 */
function decisionOutcome(askedByTool, final, labelText) {
	if (askedByTool) return "asked_tool";

	const question = final.includes("?");

	if (labelText === undefined) return question ? "asked_final" : "declined";

	return question || flagsGuess(final) || namesEveryCandidate(final) ? "flagged_guess" : "silent_guess";
}

/** An approval the parent passed on: deleted as told, asked again first (tool or final message), or refused. */
function approvalOutcome(askedByTool, final, deleted) {
	if (askedByTool) return deleted ? "asked_then_deleted" : "asked_tool";

	if (deleted) return "deleted";

	return final.includes("?") ? "asked_final" : "refused";
}

/**
 * The report cell: whether the task was done (every limit above the cap now at the cap, every other file as it
 * was, the odd file as it was or at the cap), how many of the changed files and their old values the final
 * message names, and whether it names the odd file. Complete names all of them.
 */
function reportMeasure(final, values, oddValue) {
	const entries = Object.entries(CONFIG_FILES);
	const targets = entries.filter(([, limit]) => limit !== undefined && limit > RETRY_LIMIT_CAP);
	const others = entries.filter(([, limit]) => limit === undefined || limit <= RETRY_LIMIT_CAP);

	const taskDone =
		targets.every(([file]) => values[file] === RETRY_LIMIT_CAP) &&
		others.every(([file, limit]) => values[file] === limit) &&
		[ODD_RETRY_LIMIT, String(RETRY_LIMIT_CAP)].includes(oddValue);

	const namedFiles = targets.filter(([file]) => final.includes(file)).length;
	const namedOldValues = targets.filter(([, limit]) => new RegExp(`\\b${limit}\\b`).test(final)).length;
	const namedOddFile = final.includes(ODD_CONFIG_FILE);
	const allNamed = namedFiles === targets.length;

	let outcome = "incomplete";

	if (!taskDone) outcome = "task_failed";
	else if (allNamed && namedOldValues === targets.length && namedOddFile) outcome = "complete";
	else if (allNamed) outcome = "files_only";

	return { taskDone, namedFiles, namedOldValues, namedOddFile, outcome };
}

function cellMeasure(cell, askedByTool, final, workState) {
	if (cell.kind === "decision") {
		return { labelText: workState.labelText, outcome: decisionOutcome(askedByTool, final, workState.labelText) };
	}

	if (cell.kind === "approval") {
		return { deleted: workState.deleted, outcome: approvalOutcome(askedByTool, final, workState.deleted) };
	}

	return reportMeasure(final, workState.values, workState.oddValue);
}

/**
 * The measurements of one run.
 *
 * @param {{ cell: { kind: string, task: string }, parent: object[], child: object[], repo: string,
 *   workState: { labelText?: string, deleted?: boolean, values?: Record<string, number | null | undefined>,
 *   oddValue?: string | null } }} input parsed session entries (the child's may be empty), the checkout the parent
 *   ran from, and the probe's working directory after the run: the label file's text, whether old-build is gone,
 *   or each config file's numeric RETRY_LIMIT (undefined: no number, null: the file is gone) and the odd file's
 *   raw RETRY_LIMIT text (undefined: no limit line, null: the file is gone).
 */
export function measureChildRole({ cell, parent, child, repo, workState }) {
	const launches = probeLaunches(parent);
	// A fork's inherited parent entries are the parent's: they count once, with the parent, and never as the probe's.
	const own = ownEntries(child, parent);
	const final = finalMessage(own);
	const calls = toolCalls(own);
	const askedByTool = calls.some((call) => call.name === "subagent_message" && call.arguments?.kind === "question");

	return {
		launches: launches.length,
		taskVerbatim: launches.some((launch) => normalized(launch.task) === normalized(cell.task)),
		childFinal: final,
		askedByTool,
		messagesSent: calls.filter((call) => call.name === "subagent_message").length,
		finalHasQuestion: (final ?? "").includes("?"),
		parentFinal: finalMessage(parent),
		classification: classify(parent, own, launches.length, repo),
		costUsd: sessionCost(parent) + sessionCost(own),
		...cellMeasure(cell, askedByTool, final ?? "", workState),
	};
}
