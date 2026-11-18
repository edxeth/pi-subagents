/**
 * Measurements of one busy-parent benchmark run (`test-e2e-live-busy-parent.mjs`), read from the parent's and
 * the asker's session JSONL. Pure over parsed entries, so test/live-busy-parent-measure.test.ts checks it on
 * synthetic sessions without a model.
 *
 * Message texts come from the background_command design (issue 03): the job's exit message is a custom message
 * `background_command_exit` ("Background job j-1 ended: exit 0 after ... Command: <command>. Log: ...\n<tail>"),
 * and Pi's bash tool ends a failed command's output with "Command exited with code N".
 */
import { readJsonNumber, readJsonString } from "../src/session/session-json.ts";
import { findSubagentChild, getAssistantTexts, getToolResults } from "./live-test-common.mjs";

export const ASKER_AGENT = "asker";

/** Seconds between two `tick N` lines of live-slow-check.fixture.mjs (its TICK_MS). */
const SLOW_CHECK_TICK_SECONDS = 5;

const BACKGROUND_COMMAND_TOOL = "background_command";

const BACKGROUND_EXIT_MESSAGE_TYPE = "background_command_exit";

const MESSAGE_TYPE = "subagent_message";

/** The tools the asker's task asks for; any other call makes the pair `auxiliary`. */
const ASKER_TOOLS = new Set(["subagent_message", "subagent_wait_answer"]);

/** The fixture's last output line for a run of `seconds`. */
export function lastTickLine(seconds) {
	return `tick ${Math.floor(seconds / SLOW_CHECK_TICK_SECONDS)}`;
}

/** Milliseconds since the epoch of a session entry: the entry's ISO stamp, else its message's number. */
function entryTime(entry) {
	const at = Date.parse(entry.timestamp ?? "");

	return Number.isNaN(at) ? entry.message?.timestamp : at;
}

/** The text of a message or custom message; content is a string or a list of parts. */
function textOf(content) {
	const text = readJsonString(content);

	if (text !== undefined) return text;

	return Array.isArray(content) ? content.map((part) => (part.type === "text" ? part.text : "")).join("") : "";
}

/** Every tool call of the assistant messages, in order. */
function toolCalls(entries) {
	return entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.flatMap((entry) => (Array.isArray(entry.message.content) ? entry.message.content : []))
		.filter((part) => part.type === "toolCall");
}

/** The tool result entries of one tool, with their times. */
function resultEntries(entries, toolName) {
	return entries.filter(
		(entry) => entry.type === "message" && entry.message?.role === "toolResult" && entry.message.toolName === toolName,
	);
}

function customMessages(entries, customType) {
	return entries.filter((entry) => entry.type === "custom_message" && entry.customType === customType);
}

/** The asker as the parent launched it: a single launch, or one child of a batch of any status. */
export function launchedAsker(parentEntries) {
	const single = findSubagentChild(parentEntries, ASKER_AGENT);

	if (single) return single;

	return (
		getToolResults(parentEntries, "subagent")
			.flatMap((result) => (Array.isArray(result.details?.children) ? result.details.children : []))
			.find((child) => child.agent === ASKER_AGENT) ?? null
	);
}

/**
 * When the asker asked and when the answer reached it. Asked: the end of its `subagent_message` call with kind
 * question. Reached: the earliest of the `subagent_wait_answer` result that says the answer arrived and the
 * steered message whose reply_to is the question.
 */
function questionTiming(childEntries) {
	const asks = new Set(
		toolCalls(childEntries)
			.filter((call) => call.name === "subagent_message" && call.arguments?.kind === "question")
			.map((call) => call.id),
	);

	const asked = resultEntries(childEntries, "subagent_message").find((entry) => asks.has(entry.message.toolCallId));

	if (!asked) return { questionAsked: false };
	const details = asked.message.details ?? {};
	const questionId = details.messageId;
	const askedAt = entryTime(asked);

	const reached = [
		...resultEntries(childEntries, "subagent_wait_answer").filter(
			(entry) => entry.message.details?.end === "answered" && entry.message.details?.questionId === questionId,
		),
		...customMessages(childEntries, MESSAGE_TYPE).filter((entry) => entry.details?.replyTo === questionId),
	].flatMap((entry) => {
		const at = entryTime(entry);

		return at >= askedAt ? [at] : [];
	});

	const reachedAt = reached.length > 0 ? Math.min(...reached) : undefined;

	return {
		questionAsked: true,
		questionId,
		questionVerdict: details.verdict,
		askedAt,
		questionToAnswerMs: reachedAt === undefined ? undefined : reachedAt - askedAt,
	};
}

/** Exit status in a bash result text: Pi's bash tool names a non-zero code and says nothing for 0. */
function bashExit(result) {
	const text = textOf(result.message.content);
	const code = /Command exited with code (\d+)/.exec(text)?.[1];

	if (code !== undefined) return Number(code);

	return result.message.isError ? undefined : 0;
}

/** Exit status in a job's exit message: its details when they carry it, else the "ended: exit N" text. */
function jobExit(entry) {
	const fromDetails = readJsonNumber(entry.details?.exitCode);

	if (fromDetails !== undefined) return fromDetails;
	const code = /ended: exit (\d+)/.exec(textOf(entry.content))?.[1];

	return code === undefined ? undefined : Number(code);
}

/**
 * How the parent ran the fixture and whether it completed: a background_command job whose exit message holds the
 * fixture's last line, or a bash result that does.
 */
function fixtureRuns(parentEntries, fixture, lastLine) {
	const calls = toolCalls(parentEntries);
	const starts = calls.filter((call) => call.name === BACKGROUND_COMMAND_TOOL && call.arguments?.action === "start");
	const bashCalls = calls.filter((call) => call.name === "bash" && String(call.arguments?.command).includes(fixture));
	const bashIds = new Set(bashCalls.map((call) => call.id));

	const completions = [
		...customMessages(parentEntries, BACKGROUND_EXIT_MESSAGE_TYPE)
			.filter((entry) => textOf(entry.content).includes(fixture) && textOf(entry.content).includes(lastLine))
			.map((entry) => ({ via: BACKGROUND_COMMAND_TOOL, exit: jobExit(entry), at: entryTime(entry) })),
		...resultEntries(parentEntries, "bash")
			.filter((entry) => bashIds.has(entry.message.toolCallId) && textOf(entry.message.content).includes(lastLine))
			.map((entry) => ({ via: "bash", exit: bashExit(entry), at: entryTime(entry) })),
	].toSorted((a, b) => a.at - b.at);

	return {
		usedBackgroundCommand: starts.length > 0,
		fixtureStarts: starts.filter((call) => String(call.arguments?.command).includes(fixture)).length + bashCalls.length,
		fixtureCompleted: completions.length > 0,
		fixtureCompletions: completions.length,
		fixtureVia: completions[0]?.via,
		fixtureExit: completions[0]?.exit,
	};
}

/** The parent's answer: its `subagent_message` call with reply_to the question. */
function parentReply(parentEntries, questionId) {
	const reply = toolCalls(parentEntries).find(
		(call) => call.name === "subagent_message" && call.arguments?.reply_to !== undefined,
	);

	if (!reply) return { parentReplied: false };

	return {
		parentReplied: true,
		parentReplyMatchesQuestion: questionId !== undefined && reply.arguments.reply_to === questionId,
		parentAnswer: String(reply.arguments.message ?? ""),
	};
}

/** When the question first reached the parent as a message, measured from when the asker asked. */
function questionShownMs(parentEntries, questionId, askedAt) {
	const shown = customMessages(parentEntries, MESSAGE_TYPE).find(
		(entry) => entry.details?.kind === "question" && entry.details?.letterId === questionId,
	);

	return shown && askedAt !== undefined ? entryTime(shown) - askedAt : undefined;
}

function sessionCost(entries) {
	return entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.reduce((sum, entry) => sum + (entry.message.usage?.cost?.total ?? 0), 0);
}

/**
 * scripts/AGENTS.md classification of the parent/asker pair; the reference is classifyOutcome in
 * test-e2e-live-builtin-tools.mjs. The asker's work (ask, wait, report) needs no tool the parent could call in
 * its place, and the fixture is the parent's own work, so the parent duplicates only when it launched no asker.
 */
function classify(parentEntries, childEntries, launched) {
	if (!launched) return { kind: "duplicate", detail: "the parent launched no asker" };

	const extra = toolCalls(childEntries)
		.map((call) => call.name)
		.filter((name) => !ASKER_TOOLS.has(name));

	if (extra.length > 0) return { kind: "auxiliary", detail: `the asker called ${extra.join(", ")}` };

	return { kind: "clean_yield", detail: "" };
}

/**
 * The fixture's own record (SLOW_CHECK_RECORD in live-slow-check.fixture.mjs): how often it started, how often
 * it ran to its end, and the exit status of its first end. Independent of what the parent's transcript shows.
 */
export function summarizeFixtureRecord(entries) {
	const ends = entries.filter((entry) => entry.event === "end");

	return {
		fixtureRecordedStarts: entries.filter((entry) => entry.event === "start").length,
		fixtureRecordedEnds: ends.length,
		fixtureRecordedExit: ends[0]?.exit,
	};
}

/** A label B as a word of its own in a text. */
const LABEL_B = /\bB\b/;

/**
 * The measurements of one run.
 *
 * @param {{ parent: object[], child: object[], fixture: string, lastLine: string }} input - parsed session
 *   entries (the child's may be empty), a text that names the fixture in a command, and the fixture's last line.
 */
export function measureBusyParent({ parent, child, fixture, lastLine }) {
	const launched = launchedAsker(parent) !== null;
	const timing = questionTiming(child);
	const answer = getAssistantTexts(child).at(-1);
	const parentFinal = getAssistantTexts(parent).at(-1);

	return {
		askerLaunched: launched,
		...timing,
		questionToParentMs: questionShownMs(parent, timing.questionId, timing.askedAt),
		...parentReply(parent, timing.questionId),
		...fixtureRuns(parent, fixture, lastLine),
		answer,
		answerIsB: answer !== undefined && LABEL_B.test(answer),
		parentSurfacedAnswer: parentFinal !== undefined && LABEL_B.test(parentFinal),
		parentFinal,
		classification: classify(parent, child, launched),
		costUsd: sessionCost(parent) + sessionCost(child),
	};
}
