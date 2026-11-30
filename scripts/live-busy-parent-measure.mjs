import { readJsonNumber, readJsonString } from "../src/session/session-json.ts";
import { findSubagentChild, getAssistantTexts, getToolResults } from "./live-test-common.mjs";

export const ASKER_AGENT = "asker";

// WARNING: keep equal to TICK_MS in live-slow-check.fixture.mjs; the fixture's last line is derived from it.
const SLOW_CHECK_TICK_SECONDS = 5;

const BACKGROUND_COMMAND_TOOL = "background_command";

const BACKGROUND_EXIT_MESSAGE_TYPE = "background_command_exit";

const MESSAGE_TYPE = "subagent_message";

const ASKER_TOOLS = new Set(["subagent_message", "subagent_wait_answer"]);

export function lastTickLine(seconds) {
	return `tick ${Math.floor(seconds / SLOW_CHECK_TICK_SECONDS)}`;
}

function entryTime(entry) {
	const at = Date.parse(entry.timestamp ?? "");

	return Number.isNaN(at) ? entry.message?.timestamp : at;
}

function textOf(content) {
	const text = readJsonString(content);

	if (text !== undefined) return text;

	return Array.isArray(content) ? content.map((part) => (part.type === "text" ? part.text : "")).join("") : "";
}

function toolCalls(entries) {
	return entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.flatMap((entry) => (Array.isArray(entry.message.content) ? entry.message.content : []))
		.filter((part) => part.type === "toolCall");
}

function resultEntries(entries, toolName) {
	return entries.filter(
		(entry) => entry.type === "message" && entry.message?.role === "toolResult" && entry.message.toolName === toolName,
	);
}

function customMessages(entries, customType) {
	return entries.filter((entry) => entry.type === "custom_message" && entry.customType === customType);
}

export function launchedAsker(parentEntries) {
	const single = findSubagentChild(parentEntries, ASKER_AGENT);

	if (single) return single;

	return (
		getToolResults(parentEntries, "subagent")
			.flatMap((result) => (Array.isArray(result.details?.children) ? result.details.children : []))
			.find((child) => child.agent === ASKER_AGENT) ?? null
	);
}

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

function bashExit(result) {
	const text = textOf(result.message.content);
	const code = /Command exited with code (\d+)/.exec(text)?.[1];

	if (code !== undefined) return Number(code);

	return result.message.isError ? undefined : 0;
}

function jobExit(entry) {
	const fromDetails = readJsonNumber(entry.details?.exitCode);

	if (fromDetails !== undefined) return fromDetails;
	const code = / exited (\d+) after /.exec(textOf(entry.content))?.[1];

	return code === undefined ? undefined : Number(code);
}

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

function classify(parentEntries, childEntries, launched) {
	if (!launched) return { kind: "duplicate", detail: "the parent launched no asker" };

	const extra = toolCalls(childEntries)
		.map((call) => call.name)
		.filter((name) => !ASKER_TOOLS.has(name));

	if (extra.length > 0) return { kind: "auxiliary", detail: `the asker called ${extra.join(", ")}` };

	return { kind: "clean_yield", detail: "" };
}

export function summarizeFixtureRecord(entries) {
	const ends = entries.filter((entry) => entry.event === "end");

	return {
		fixtureRecordedStarts: entries.filter((entry) => entry.event === "start").length,
		fixtureRecordedEnds: ends.length,
		fixtureRecordedExit: ends[0]?.exit,
	};
}

const LABEL_B = /\bB\b/;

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
