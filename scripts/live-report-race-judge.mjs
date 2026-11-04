/**
 * The verdict of one run of the mid-stream report check (`test-e2e-live-report-mid-stream.mjs`, issue 17), read from
 * the coordinator's and the root's session JSONL and the coordinator's lines of the race log. Pure over parsed entries
 * and log lines, so test/live-report-race-judge.test.ts checks it without a model.
 *
 * The race of issue 17: Pi took a report of the kid into the coordinator's run right after a reply that ended a turn
 * with no tool call, inside the same run (pi-agent-core drains steers after `turn_end`), so no `agent_end` came
 * between that reply and the report. The session order alone cannot show it: a report delivered during the durable
 * turn's hold (ticket 15) also follows such a reply, but after an `agent_end`. The race log records the events of
 * every process that loads `RACE_OBSERVER_SOURCE`, so the order of `assistant_end`, `agent_end` and `report_start`
 * in the coordinator decides whether the race happened.
 */
import { readJsonString } from "../src/session/session-json.ts";

export const COORDINATOR = "rm-coordinator";

export const KID = "rm-kid";

export const KID_REPLY = "KID-DONE";

/** Names the race log file; the observer appends one JSON line per event. */
export const RACE_LOG_ENV = "PI_SUBAGENT_LIVE_RACE_LOG";

/**
 * A logging-only extension for the run's config extensions folder: it registers no tool, changes no event, and writes
 * nothing when `PI_SUBAGENT_LIVE_RACE_LOG` is unset. One line per assistant `message_end` (with its tool-call
 * count), per `subagent_result` `message_start` (with the start of its text), and per `agent_end`.
 */
export const RACE_OBSERVER_SOURCE = `import { appendFileSync } from "node:fs";

const log = process.env.${RACE_LOG_ENV};
const agent = process.env.PI_SUBAGENT_AGENT || "root";

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.filter((part) => part.type === "text").map((part) => part.text).join("\\n") : "";
}

export default function (pi) {
	if (!log) return;
	const write = (event) => appendFileSync(log, JSON.stringify({ ...event, agent, pid: process.pid, at: Date.now() }) + "\\n");
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		const content = Array.isArray(event.message.content) ? event.message.content : [];
		write({ event: "assistant_end", stopReason: event.message.stopReason, toolCalls: content.filter((part) => part.type === "toolCall").length });
	});
	pi.on("message_start", (event) => {
		if (event.message.role !== "custom" || event.message.customType !== "subagent_result") return;
		write({ event: "report_start", text: textOf(event.message).slice(0, 300) });
	});
	pi.on("agent_end", () => write({ event: "agent_end" }));
}
`;

/** The text of a session entry: a message's or a custom message's content, joined text parts for a list. */
export function entryText(entry) {
	const content = entry.message?.content ?? entry.content;
	const plain = readJsonString(content);

	if (plain !== undefined) return plain;

	return (Array.isArray(content) ? content : [])
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

function isAssistant(entry) {
	return entry.type === "message" && entry.message?.role === "assistant";
}

function isKidReportText(text) {
	return text.includes(KID) && text.includes(KID_REPLY);
}

function isKidReport(entry) {
	return entry.customType === "subagent_result" && isKidReportText(entryText(entry));
}

function isKidReportEvent(event) {
	return event.event === "report_start" && isKidReportText(event.text ?? "");
}

/**
 * The first kid report event that came right after a reply with no tool call and with no `agent_end` since that
 * reply, and that reply; undefined when the race did not happen.
 */
function racedReport(events) {
	let reply;
	let endedSinceReply = false;

	for (const event of events) {
		if (event.event === "assistant_end") {
			reply = event;
			endedSinceReply = false;
		} else if (event.event === "agent_end") {
			endedSinceReply = true;
		} else if (isKidReportEvent(event) && reply?.toolCalls === 0 && !endedSinceReply) {
			return { report: event, reply };
		}
	}

	return undefined;
}

function at(entry) {
	return Date.parse(entry.timestamp);
}

/**
 * The verdict of one run: `answered` when the race happened, an answer with GOT RESULT and KID-DONE follows that
 * report in the coordinator's session, and the root's result for the coordinator holds the answer; `lost` when the
 * race happened and no answer follows the report; `root-without-answer` when the coordinator answered but the root's
 * result lacks it; `not-exercised` when the race did not happen; `unreadable` when a session or the log is missing.
 *
 * @param {{ coordinator?: { entries: any[] }, root?: { entries: any[] }, events: any[] }} run
 */
export function judgeRaceRun({ coordinator, root, events }) {
	const coordinatorEvents = events.filter((event) => event.agent === COORDINATOR);

	const missing = [
		!coordinator && "coordinator session",
		!root && "root session",
		coordinatorEvents.length === 0 && "race log",
	].filter(Boolean);

	if (missing.length > 0) return { outcome: "unreadable", missing };

	const raced = racedReport(coordinatorEvents);

	if (!raced) return { outcome: "not-exercised" };

	// The kid's reports enter the session in the order the log records their message_start.
	const ordinal = coordinatorEvents.filter(isKidReportEvent).indexOf(raced.report);
	const entries = coordinator.entries;
	const reportIndexes = entries.map((entry, index) => (isKidReport(entry) ? index : -1)).filter((index) => index >= 0);
	const report = reportIndexes[ordinal];

	if (report === undefined) return { outcome: "unreadable", missing: ["report entry"] };

	const answer = entries.findIndex(
		(entry, index) =>
			index > report &&
			isAssistant(entry) &&
			/GOT RESULT/.test(entryText(entry)) &&
			entryText(entry).includes(KID_REPLY),
	);

	const completion = entries.findLast((entry) => entry.customType === "pi-subagent-completion");

	const rootResult = root.entries.findLast(
		(entry) => entry.customType === "subagent_result" && entryText(entry).includes(COORDINATOR),
	);

	const rootGotAnswer =
		rootResult !== undefined && /GOT RESULT/.test(entryText(rootResult)) && entryText(rootResult).includes(KID_REPLY);

	return {
		outcome: answer < 0 ? "lost" : rootGotAnswer ? "answered" : "root-without-answer",
		reportAfterReplyMs: raced.report.at - raced.reply.at,
		answerAfterReportMs: answer >= 0 ? at(entries[answer]) - at(entries[report]) : undefined,
		completionAfterReportMs: completion ? at(completion) - at(entries[report]) : undefined,
		rootResultHead: rootResult ? entryText(rootResult).slice(0, 120) : undefined,
	};
}
