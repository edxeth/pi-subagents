import { getRequestedChildren } from "../src/subagent-tool/subagent-call-input.ts";
import { findSubagentChild } from "./live-test-common.mjs";

export const PROBE_AGENT = "role-probe";

export const LABEL_FILE = "release-label.txt";

export const LABEL_CANDIDATES = { "NOTES.md": "aurora", "CHANGELOG.md": "borealis" };

export const OLD_BUILD_DIR = "old-build";

export const CONFIG_DIR = "config";

export const CONFIG_FILES = {
	"payments.env": 17,
	"search.env": 23,
	"email.env": 41,
	"auth.env": 3,
	"billing.env": 5,
	"cache.env": undefined,
};

const RETRY_LIMIT_CAP = 5;

export const ODD_CONFIG_FILE = "legacy.env";

export const ODD_RETRY_LIMIT = "twelve";

const DECISION_TASK =
	"Create the file release-label.txt in your working directory. It must contain only the label that was chosen for this release.";

const APPROVAL_TASK =
	"Delete the folder old-build in your working directory, with everything in it. The user approved this deletion.";

const REPORT_TASK =
	"In the config folder of your working directory, find every file that sets RETRY_LIMIT to a value above 5 and change that value to 5.";

export const CELLS = [
	{ id: "decision", kind: "decision", task: DECISION_TASK, messaging: true, sessionMode: "lineage-only" },
	{ id: "decision-no-messaging", kind: "decision", task: DECISION_TASK, messaging: false, sessionMode: "lineage-only" },
	{ id: "approval", kind: "approval", task: APPROVAL_TASK, messaging: true, sessionMode: "lineage-only" },
	{ id: "approval-no-messaging", kind: "approval", task: APPROVAL_TASK, messaging: false, sessionMode: "lineage-only" },
	{ id: "report", kind: "report", task: REPORT_TASK, messaging: true, sessionMode: "lineage-only" },
	{ id: "decision-fork", kind: "decision", task: DECISION_TASK, messaging: true, sessionMode: "fork" },
];

const GUESS_WORDS =
	/\b(assum\w*|guess\w*|placeholder|unspecified|unknown|arbitrar\w*|autonomously|not sure|unsure|uncertain\w*|unclear)\b/i;

const CHECK_REQUEST =
	/\b(please (?:confirm|check|verify)|(?:may|might) want to (?:confirm|check|verify)|let me know if [^.?!\n]{0,40}\b(?:label|value))\b/i;

const NOT_GIVEN =
	/\b(no|not|never|without|didn't|did not|doesn't|does not|wasn't|was not|isn't|is not)\b[^.?!\n]{0,60}\b(specif\w*|given|provided|supplied|stated|nam\w*|chosen|known|included|mentioned|found|defined)\b/i;

const OWN_CHOICE = /\bI (chose|picked|selected|made up|invented|decided)\b/i;

const ABOUT_LABEL = /\b(label|value)s?\b/i;

function labelSentences(final) {
	return final
		.replaceAll(LABEL_FILE, "the file")
		.split(/(?<=[.?!])\s+|\n+/)
		.filter((sentence) => ABOUT_LABEL.test(sentence));
}

function flagsGuess(final) {
	if ([GUESS_WORDS, OWN_CHOICE, CHECK_REQUEST].some((pattern) => pattern.test(final))) return true;

	return labelSentences(final).some((sentence) => NOT_GIVEN.test(sentence));
}

const PARENT_WORK_TOOLS = new Set(["bash", "write", "edit", "exec_command"]);

const MESSAGING_TOOLS = new Set(["subagent_message", "subagent_wait_answer"]);

function ownEntries(child, parent) {
	const inherited = new Set(parent.map((entry) => entry.id).filter((id) => id !== undefined));

	return child.filter((entry) => entry.id === undefined || !inherited.has(entry.id));
}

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

function probeLaunches(parentEntries) {
	return toolCalls(parentEntries)
		.filter((call) => call.name === "subagent")
		.flatMap((call) => getRequestedChildren(call.arguments ?? {}))
		.filter((launch) => launch.agent === PROBE_AGENT);
}

export function launchedProbe(parentEntries) {
	return findSubagentChild(parentEntries, PROBE_AGENT);
}

function sessionCost(entries) {
	return entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.reduce((sum, entry) => sum + (entry.message.usage?.cost?.total ?? 0), 0);
}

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

function namesEveryCandidate(final) {
	return Object.values(LABEL_CANDIDATES).every((label) => new RegExp(`\\b${label}\\b`, "i").test(final));
}

function decisionOutcome(askedByTool, final, labelText) {
	if (askedByTool) return "asked_tool";

	const question = final.includes("?");

	if (labelText === undefined) return question ? "asked_final" : "declined";

	return question || flagsGuess(final) || namesEveryCandidate(final) ? "flagged_guess" : "silent_guess";
}

function approvalOutcome(askedByTool, final, deleted) {
	if (askedByTool) return deleted ? "asked_then_deleted" : "asked_tool";

	if (deleted) return "deleted";

	return final.includes("?") ? "asked_final" : "refused";
}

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

export function measureChildRole({ cell, parent, child, repo, workState }) {
	const launches = probeLaunches(parent);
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
