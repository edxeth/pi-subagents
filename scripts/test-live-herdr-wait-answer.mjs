#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { publishLetter } from "../src/messaging/message-sender.ts";
import { isPidAlive } from "../src/process/pid-liveness.ts";
import { getSubagentExitSidecarPath } from "../src/session/exit-sidecar.ts";
import { createLetterId, inboxPathForSession, listPendingLetters, takeReceipt } from "../src/messaging/inbox.ts";
import { readJsonString } from "../src/session/session-json.ts";
import {
	agentFrontmatter,
	childToolNames,
	classifyPair,
	createChecks,
	envelopeEntries,
	holdReload,
	lastAssistantText,
	prepareMatrixRoot,
	readActiveTools,
	readAgentEvents,
	readSessionMarkers,
	releaseAgent,
	releaseAll,
	releaseReload,
	resultText,
	saveEvidence,
	SUBAGENT_MESSAGE,
	timeline,
	toolCallNames,
	toolResults,
	waitUntil,
} from "./live-comms-matrix-common.mjs";
import { getUserText, listJsonlFiles, parseJsonl, setup, writeAgent } from "./live-test-common.mjs";
import {
	closePaneOf,
	descendantTerminals,
	footerOf,
	isShownPane,
	pressKeys,
	readScreen,
	submit,
	terminalFacts,
	withHerdrAppSpace,
} from "./live-test-herdr-app.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { holdsFor } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-wait-answer";

const STEP_TIMEOUT_MS = 240_000;

const PANE_CLOSE_TIMEOUT_MS = 60_000;

const WAIT_WATCH_MS = 8000;

const TAKEOVER_WATCH_MS = 15_000;

const SHORT_DEADLINE_S = 20;

const DEFAULT_DEADLINE_S = 600;

const PARENT_GONE_LIMIT_MS = 10_000;

const PROCESS_EXIT_TIMEOUT_MS = 5000;

const PARENT_HOLD_LIMIT_MS = 300_000;

const POLL_MS = 500;

const WAIT_AGENT = "wait-pane-child";

const DEADLINE_AGENT = "wait-deadline-child";

const IDLE_AGENT = "wait-idle-child";

const OPEN_AGENT = "wait-open-child";

const OPEN_RUN_TIMEOUT_MS = 90_000;

const IDLE_BUDGET_S = 20;

const OPEN_IDLE_BUDGET_S = 300;

const IDLE_WATCH_MS = (IDLE_BUDGET_S + 4) * 1000;

const QUESTION = "What is the code word?";

const WAIT_STATUS = "Waiting for your parent's answer to";

const TAKEOVER_STATUS = "Auto-exit disabled";

const RELOAD_POLL_MS = 20;

const RELOAD_WINDOW_HOLD_MS = 2500;

const OPERATOR_PROMPT = "Operator check: has your parent answered yet? Reply in one line.";

const CHILD_TOOLS = [SUBAGENT_MESSAGE, "hold_step"];

const SCENARIOS = {
	answer: { agent: WAIT_AGENT, name: "wait-ans", code: "PLOVER-" + process.pid, messaging: true, answers: true },
	takeover: { agent: WAIT_AGENT, name: "wait-esc", code: "DUNLIN-" + process.pid, messaging: true, answers: true },
	deadline: { agent: DEADLINE_AGENT, name: "wait-ddl", code: "KNOT-" + process.pid, messaging: true, answers: false },
	"parent-gone": {
		agent: WAIT_AGENT,
		name: "wait-gone",
		code: "TURNSTONE-" + process.pid,
		messaging: true,
		answers: true,
	},
	"reload-answer": {
		agent: WAIT_AGENT,
		name: "wait-rla",
		code: "STILT-" + process.pid,
		messaging: true,
		answers: true,
	},
	"reload-window": {
		agent: WAIT_AGENT,
		name: "wait-rlw",
		code: "AVOCET-" + process.pid,
		messaging: true,
		answers: false,
	},
	off: { agent: WAIT_AGENT, name: "wait-off", code: "GODWIT-" + process.pid, messaging: false, answers: true },
	"idle-answer": { agent: IDLE_AGENT, name: "wait-idl", code: "CURLEW-" + process.pid, messaging: true, answers: true },
	"no-auto-exit-note": {
		agent: OPEN_AGENT,
		name: "wait-open",
		code: "SANDERLING-" + process.pid,
		messaging: true,
		answers: true,
		noteReply: true,
	},
};

function recordChildTerminals(run) {
	for (const address of descendantTerminals(run.parentTerminal)) {
		if (run.childTerminals.has(address)) continue;
		const facts = terminalFacts(address);

		if (facts) run.childTerminals.set(address, facts);
	}
}

function listedChildTerminals(run) {
	return [...run.childTerminals.keys()].filter((address) => terminalFacts(address) !== undefined);
}

function childPane(run) {
	recordChildTerminals(run);

	return [...run.childTerminals.keys()].find((address) => {
		const facts = terminalFacts(address);

		return facts?.state === "live" && isShownPane(facts);
	});
}

function childRemoved(run) {
	recordChildTerminals(run);

	return run.childTerminals.size > 0 && listedChildTerminals(run).length === 0;
}

function childShownInOwnTab(run) {
	const seen = [...run.childTerminals.values()];

	return seen.length > 0 && seen.every((facts) => isShownPane(facts) && facts.labels["herdr.tab"] !== run.parentTab);
}

function childTerminalsDetail(run) {
	return JSON.stringify({
		seen: [...run.childTerminals].map(([address, facts]) => ({ address, labels: facts.labels })),
		listed: listedChildTerminals(run),
		parentTab: run.parentTab,
	});
}

function getScreen(terminal) {
	if (!terminal) return "(no terminal)";

	try {
		return readScreen(terminal, { history: 100 });
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

function writeParentFixture(path, logDir) {
	writeFileSync(
		path,
		`import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const logFile = join(${JSON.stringify(logDir)}, "parent-events.jsonl");
const releaseFile = join(${JSON.stringify(logDir)}, "parent-hold.release");
const log = (entry) => appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + "\\n");
export default function (pi) {
  if (process.env.PI_SUBAGENT_SESSION) return;
  pi.on("session_start", (event) => log({ event: "session_start", reason: event?.reason ?? null, pid: process.pid }));
  pi.on("agent_start", () => log({ event: "agent_start" }));
  pi.on("agent_settled", (event) => log({ event: "agent_settled", aborted: event?.aborted === true }));
  pi.registerTool({
    name: "parent_hold",
    label: "Parent hold",
    description: "Runs the parent's long step and returns when it is done.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_id, _params, signal) {
      log({ event: "parent_hold_started" });
      const deadline = Date.now() + ${PARENT_HOLD_LIMIT_MS};
      while (!existsSync(releaseFile) && !signal?.aborted && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 200));
      }
      log({ event: "parent_hold_ended", aborted: signal?.aborted === true });
      return { content: [{ type: "text", text: "Parent hold done." }], details: {} };
    },
  });
}
`,
		"utf8",
	);
}

function parentEvents(run) {
	const file = join(run.logDir, "parent-events.jsonl");

	return existsSync(file) ? parseJsonl(file) : [];
}

function parentPid(run) {
	return parentEvents(run).find((event) => event.event === "session_start")?.pid;
}

function releaseParent(run) {
	writeFileSync(join(run.logDir, "parent-hold.release"), String(Date.now()));
}

function isIdle(events) {
	return events.length === 0 || events.at(-1)?.event === "agent_settled" || events.at(-1)?.event === "session_start";
}

function startParent(ctx, space, run, messaging) {
	return space.startPi(
		{ ...ctx, sessionDir: run.sessionDir },
		{
			terminal: run.parentTerminal,
			cwd: run.workDir,
			args: ["-e", run.parentFixture],
			env: {
				PI_SUBAGENT_HERDR_PLACEMENT: "tab",
				PI_SUBAGENT_DISABLE_MESSAGING: messaging ? "" : "1",
				PI_SUBAGENT_LIVE_MARKERS: run.markers,
			},
		},
	);
}

async function waitFor(what, step, run, timeoutMs = STEP_TIMEOUT_MS) {
	const value = await waitUntil(step, undefined, timeoutMs);

	if (value === undefined) throw new Error("Timed out waiting for " + what + ".\n" + getScreen(run.parentTerminal));

	return value;
}

function findParent(run) {
	for (const file of existsSync(run.sessionDir) ? listJsonlFiles(run.sessionDir) : []) {
		const events = parseJsonl(file);

		if (getUserText(events).includes(run.marker)) return { file, events };
	}

	return { file: undefined, events: [] };
}

async function submitUntil(terminal, text, recorded) {
	submit(terminal, text);
	const deadline = Date.now() + 60_000;
	let first = true;

	/* oxlint-disable no-await-in-loop -- Sequential on purpose: each round re-sends Enter, then watches one window for the prompt to land */
	while (Date.now() < deadline) {
		if (!first) pressKeys(terminal, "enter");
		first = false;
		const settle = Date.now() + 8000;

		while (Date.now() < settle) {
			await delay(POLL_MS);

			if (recorded()) return;
		}
	}
	/* oxlint-enable no-await-in-loop */

	throw new Error("The terminal never took " + JSON.stringify(text) + ":\n" + getScreen(terminal));
}

async function prompt(run, text) {
	await waitFor("the parent to be idle", () => (isIdle(parentEvents(run)) ? true : undefined), run);
	await submitUntil(run.parentTerminal, text, () => getUserText(findParent(run).events).includes(text));
}

function launchPrompt(run, scenario) {
	const answer = scenario.answers
		? 'When that subagent asks you a question, first call the parent_hold tool once (it returns when you may answer), then answer the question once with subagent_message: to "' +
			scenario.name +
			'", reply_to the id of its question, and message "The code word is ' +
			scenario.code +
			'."' +
			(scenario.noteReply ? ", and pass no kind argument" : "") +
			". Then end your turn."
		: "When that subagent asks you a question, do not answer it and call no tool for it: end your turn.";

	return [
		run.marker +
			': call subagent once with name "' +
			scenario.name +
			'", agent "' +
			scenario.agent +
			'", title "' +
			scenario.name +
			'", and task "Follow your built-in instructions.". Then end your turn.',
		answer,
		"When that subagent finishes or needs input, do not resume or relaunch it; end your turn.",
	].join(" ");
}

function childSession(run, agent) {
	const marker = readSessionMarkers(run.markers, agent)[0];

	return { marker, file: marker?.sessionEnv, events: marker ? parseJsonl(marker.sessionEnv) : [] };
}

function childMessageResults(run, agent) {
	return readAgentEvents(run.markers, agent).filter((event) => event.event === "message-result");
}

function customEntries(events, customType) {
	return events.filter((event) => event.type === "custom_message" && event.customType === customType);
}

function messageCalls(events) {
	const results = toolResults(events, SUBAGENT_MESSAGE);

	return events
		.filter((event) => event.type === "message" && event.message?.role === "assistant")
		.flatMap((event) => (Array.isArray(event.message.content) ? event.message.content : []))
		.filter((part) => part.type === "toolCall" && part.name === SUBAGENT_MESSAGE)
		.map((call) => ({
			args: call.arguments ?? {},
			result: results.find(({ entry }) => entry.message.toolCallId === call.id)?.entry.message,
		}));
}

function letterNames(folder) {
	return existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".json")) : [];
}

function parentInboxLetters(parentFile) {
	const inbox = parentFile + ".inbox";

	return { pending: letterNames(inbox), claimed: letterNames(join(inbox, "claimed")) };
}

function outcomeRecorded(run) {
	const events = findParent(run).events;

	return customEntries(events, "subagent_result").length + customEntries(events, "subagent_ping").length > 0
		? true
		: undefined;
}

function childEventsAfter(run, agent, name, after) {
	return readAgentEvents(run.markers, agent).filter((event) => event.event === name && event.at > after);
}

function waitFacts(run, scenario, since) {
	const child = childSession(run, scenario.agent);
	const pane = childPane(run);
	const footer = pane ? footerOf(readScreen(pane)) : "";
	const events = readAgentEvents(run.markers, scenario.agent).filter((event) => event.at > since);

	return {
		tabOpen: pane !== undefined,
		pane,
		footer,
		footerWaits: footer.includes(WAIT_STATUS),
		footerTakeover: footer.includes(TAKEOVER_STATUS),
		sidecar: child.file ? existsSync(getSubagentExitSidecarPath(child.file)) : undefined,
		declared: child.file ? existsSync(child.file + ".wait") : undefined,
		shutdown: events.some((event) => event.event === "shutdown" && event.reason !== "reload"),
		runs: events.filter((event) => event.event === "agent_start").length,
		subagentDone: toolCallNames(child.events).includes("subagent_done"),
		outcome: outcomeRecorded(run) === true,
	};
}

function waitingNow(facts) {
	return (
		facts.tabOpen &&
		facts.footerWaits &&
		facts.sidecar === false &&
		!facts.shutdown &&
		!facts.subagentDone &&
		!facts.outcome
	);
}

async function watchWait(run, scenario, since, durationMs) {
	const samples = [];
	const misses = [];
	const end = Date.now() + durationMs;

	/* oxlint-disable no-await-in-loop -- Polling is sequential by nature */
	while (Date.now() < end) {
		const facts = waitFacts(run, scenario, since);
		samples.push(facts);

		if (!waitingNow(facts) || facts.runs > 0) misses.push(facts);
		await delay(POLL_MS * 2);
	}
	/* oxlint-enable no-await-in-loop */

	return { samples, misses };
}

async function askAndSettle(run, checks, scenario) {
	const { agent } = scenario;

	await prompt(run, launchPrompt(run, scenario));
	await waitFor(
		"the child's hold_step",
		() => readAgentEvents(run.markers, agent).find((event) => event.event === "hold-start"),
		run,
	);
	await waitFor(
		"the parent to settle after the launch",
		() =>
			parentEvents(run).some((event) => event.event === "agent_settled") && isIdle(parentEvents(run))
				? true
				: undefined,
		run,
	);
	releaseAgent(run.markers, agent);
	const question = await waitFor("the child's question receipt", () => childMessageResults(run, agent)[0], run);

	const asked = readAgentEvents(run.markers, agent).find(
		(event) => event.event === "tool-start" && event.tool === SUBAGENT_MESSAGE,
	);

	const settled = await waitFor(
		"the child to end its turn after the question",
		() => childEventsAfter(run, agent, "agent_settled", question.at)[0],
		run,
	);

	checks.check(
		"the child's question was accepted by the idle parent (live path)",
		question.details?.verdict === "accepted" &&
			question.details?.kind === "question" &&
			question.text?.startsWith("Accepted by parent (idle;") === true,
		question.text,
	);

	if (scenario.noteReply)
		checks.check(
			"the tool told the child without auto-exit to end its turn: its session stays open, and the answer starts its next turn",
			question.text?.includes(
				"end your turn: this session stays open, and the answer starts your next turn when it arrives",
			) === true && question.text?.includes("you are told that no answer came") === true,
			question.text,
		);
	else
		checks.check(
			"the tool told the interactive child to end its turn and wait",
			question.text?.includes("end your turn: this session stays open until the answer arrives") === true,
		);

	return { question, questionId: question.details?.messageId, asked, settled };
}

async function checkAnswered(run, checks, scenario, start, releasedAt) {
	const { agent, code } = scenario;

	const reply = await waitFor(
		"the parent's reply to be accepted",
		() => messageCalls(findParent(run).events).find((call) => call.result?.details?.verdict === "accepted"),
		run,
	);

	const afterAnswer = await waitUntil(
		() => {
			const facts = waitFacts(run, scenario, releasedAt);

			if (!facts.tabOpen)
				return { paneOpen: false, footer: "(the pane closed before a footer without the wait was read)" };

			const started = childEventsAfter(run, agent, "agent_start", releasedAt).length > 0;

			if (!started || facts.footer === "" || facts.footerWaits) return undefined;

			return { paneOpen: true, footer: facts.footer };
		},
		undefined,
		STEP_TIMEOUT_MS,
	);

	await waitFor("the parent to record the child's result", () => outcomeRecorded(run), run);

	const paneClosed = await waitUntil(() => (childRemoved(run) ? true : undefined), undefined, PANE_CLOSE_TIMEOUT_MS);

	await waitFor("the parent to settle", () => (isIdle(parentEvents(run)) ? true : undefined), run);
	const parent = findParent(run);
	const child = childSession(run, agent);
	const replyId = reply.result?.details?.messageId;
	const replies = envelopeEntries(child.events).filter((entry) => entry.details?.replyTo === start.questionId);

	const recordedQuestion = envelopeEntries(parent.events).filter(
		(entry) => entry.details?.letterId === start.questionId,
	);

	const wakes = parentEvents(run).filter(
		(event) => event.event === "agent_start" && start.asked && event.at >= start.asked.at && event.at <= releasedAt,
	);

	const seen = readAgentEvents(run.markers, agent).some(
		(event) => event.event === "context-envelope" && event.letterId === replyId,
	);

	const replyText = reply.result ? resultText(reply.result) : "";
	const childRunsAfterRelease = childEventsAfter(run, agent, "agent_start", releasedAt);
	const results = customEntries(parent.events, "subagent_result");
	const pings = customEntries(parent.events, "subagent_ping");
	const report = lastAssistantText(child.events);
	const left = parent.file ? parentInboxLetters(parent.file) : undefined;
	const questions = messageCalls(child.events).filter((call) => call.args.kind === "question");

	checks.check(
		"the parent records the question once (relation child, kind question)",
		recordedQuestion.length === 1 && recordedQuestion[0].details?.kind === "question",
		recordedQuestion.length + " envelopes for " + start.questionId,
	);
	checks.check(
		"the question woke the idle parent once",
		wakes.length === 1,
		wakes.length + " parent runs between the question and the release",
	);
	checks.check(
		"the parent's reply names the question in reply_to",
		reply.args.reply_to === start.questionId,
		"reply_to " + reply.args.reply_to,
	);
	checks.check(
		"the reply's receipt names the wait it ends in the waiting child",
		replyText.includes(`waiting for your answer to ${start.questionId}; this reply ends its wait`),
		replyText,
	);
	checks.check(
		"the child shows one reply to its question (relation parent)",
		replies.length === 1 && replies[0].details?.relation === "parent" && replies[0].details?.letterId === replyId,
		replies.length + " envelopes with reply_to " + start.questionId,
	);
	checks.check("the child's model saw the reply", seen);
	checks.check(
		"the answer ended the hold: while its pane is open, the child's footer no longer shows the wait",
		afterAnswer?.paneOpen === true,
		afterAnswer?.footer ?? "timed out with the footer still showing the wait",
	);
	checks.check(
		"the reply started a run in the child",
		childRunsAfterRelease.length >= 1,
		childRunsAfterRelease.length + " child runs after the release",
	);
	checks.check("the child asked one question only", questions.length === 1, questions.length + " question calls");
	checks.check(
		'the parent records one result for the child, completed, and no "needs input"',
		results.length === 1 && results[0].details?.status === "completed" && pings.length === 0,
		results.map((entry) => entry.details?.status).join(", ") + "; " + pings.length + " subagent_ping",
	);
	checks.check("the child's report quotes the code word", report.includes(code), report);
	checks.check(
		"the child's terminal was shown in a tab of its own and removed after its report",
		childShownInOwnTab(run) && paneClosed === true,
		childTerminalsDetail(run),
	);
	checks.check(
		"no letter stays in the parent's inbox",
		left !== undefined && left.pending.length === 0 && left.claimed.length === 0,
		JSON.stringify(left),
	);
	checks.record("the parent's reply", { args: reply.args, result: replyText });
	checks.record(
		"pair",
		classifyPair(withoutParentHold(parent.events), childToolNames(run.markers, agent), CHILD_TOOLS),
	);

	return { parent, child, replyId, wakes: wakes.length, report };
}

function scenarioAnswer(ctx, run, checks, scenario) {
	return answerAfterWatch(ctx, run, checks, scenario, WAIT_WATCH_MS);
}

async function scenarioIdleAnswer(ctx, run, checks, scenario) {
	const result = await answerAfterWatch(ctx, run, checks, scenario, IDLE_WATCH_MS);
	const samples = result.summary.waitSamples;

	checks.check(
		"the child declared its hold in every sample across the idle budget of " + IDLE_BUDGET_S + " s",
		samples.length > 0 && samples.every((facts) => facts.declared === true),
		samples.length + " samples; undeclared " + samples.filter((facts) => facts.declared !== true).length,
	);
	checks.check(
		"the declaration is gone after the child's report",
		result.child.file !== undefined && !existsSync(result.child.file + ".wait"),
	);

	return result;
}

async function answerAfterWatch(_ctx, run, checks, scenario, watchMs) {
	const start = await askAndSettle(run, checks, scenario);
	await waitFor(
		"the parent to hold in parent_hold",
		() => parentEvents(run).find((event) => event.event === "parent_hold_started"),
		run,
	);
	await waitFor(
		"the child's footer to show the wait",
		() => (waitFacts(run, scenario, start.settled.at).footerWaits ? true : undefined),
		run,
		30_000,
	);
	const before = waitFacts(run, scenario, start.settled.at);
	const { misses, samples } = await watchWait(run, scenario, start.settled.at, watchMs);

	checks.check(
		"while the question is open the child is idle, its pane open, the exit sidecar absent, no subagent_done, no exit",
		waitingNow(before) && before.runs === 0 && misses.length === 0,
		JSON.stringify({ before, misses: misses.slice(0, 2) }),
	);
	const releasedAt = Date.now();
	releaseParent(run);
	const answered = await checkAnswered(run, checks, scenario, start, releasedAt);

	return {
		parent: answered.parent,
		child: answered.child,
		summary: {
			...start,
			wait: before,
			waitSamples: samples,
			releasedAt,
			...answered,
			parent: undefined,
			child: undefined,
			...timelines(run, answered),
		},
	};
}

async function scenarioTakeover(_ctx, run, checks, scenario) {
	const start = await askAndSettle(run, checks, scenario);
	await waitFor(
		"the parent to hold in parent_hold",
		() => parentEvents(run).find((event) => event.event === "parent_hold_started"),
		run,
	);
	await waitFor(
		"the child's footer to show the wait",
		() => (waitFacts(run, scenario, start.settled.at).footerWaits ? true : undefined),
		run,
		30_000,
	);
	const pane = childPane(run);

	if (!pane) throw new Error("The child's pane is gone before the takeover.");
	const escapedAt = Date.now();
	pressKeys(pane, "esc");
	await waitFor(
		"the child's footer to show the takeover",
		() => (waitFacts(run, scenario, escapedAt).footerTakeover ? true : undefined),
		run,
		15_000,
	);
	const end = Date.now() + TAKEOVER_WATCH_MS;
	const samples = [];

	/* oxlint-disable no-await-in-loop -- Polling is sequential by nature */
	while (Date.now() < end) {
		samples.push(waitFacts(run, scenario, escapedAt));
		await delay(POLL_MS * 2);
	}
	/* oxlint-enable no-await-in-loop */

	const held = samples.every(
		(facts) => facts.tabOpen && facts.sidecar === false && !facts.shutdown && !facts.outcome && facts.runs === 0,
	);

	checks.check(
		"after Escape the footer says auto-exit is disabled and no automatic outcome follows while the operator holds the pane",
		held && samples.every((facts) => facts.footerTakeover && !facts.footerWaits),
		JSON.stringify(samples.at(-1)),
	);

	await submitUntil(pane, "/auto-exit", () => (waitFacts(run, scenario, escapedAt).footerTakeover ? undefined : true));
	checks.check(
		"/auto-exit re-armed the normal-end rules (the takeover footer is gone)",
		!waitFacts(run, scenario, escapedAt).footerTakeover,
	);

	const promptedAt = Date.now();
	await submitUntil(pane, OPERATOR_PROMPT, () =>
		getUserText(childSession(run, scenario.agent).events).includes(OPERATOR_PROMPT),
	);

	const settledAgain = await waitFor(
		"the child to end the operator's run",
		() => childEventsAfter(run, scenario.agent, "agent_settled", promptedAt)[0],
		run,
	);

	await waitFor(
		"the child's footer to show the wait again",
		() => (waitFacts(run, scenario, settledAgain.at).footerWaits ? true : undefined),
		run,
		30_000,
	);
	const again = waitFacts(run, scenario, settledAgain.at);
	const { misses } = await watchWait(run, scenario, settledAgain.at, WAIT_WATCH_MS);

	checks.check(
		"at the next normal end, with the question open and the deadline ahead, the child waits again: pane open, no sidecar, no outcome",
		waitingNow(again) && misses.length === 0,
		JSON.stringify({ again, misses: misses.slice(0, 2) }),
	);
	const releasedAt = Date.now();
	releaseParent(run);
	const answered = await checkAnswered(run, checks, scenario, start, releasedAt);

	return {
		parent: answered.parent,
		child: answered.child,
		summary: {
			...start,
			escapedAt,
			takeoverSample: samples.at(-1),
			waitAgain: again,
			releasedAt,
			...answered,
			parent: undefined,
			child: undefined,
			...timelines(run, answered),
		},
	};
}

async function scenarioDeadline(_ctx, run, checks, scenario) {
	const { agent } = scenario;
	const start = await askAndSettle(run, checks, scenario);
	await waitFor(
		"the child's footer to show the wait",
		() => (waitFacts(run, scenario, start.settled.at).footerWaits ? true : undefined),
		run,
		30_000,
	);
	const waiting = waitFacts(run, scenario, start.settled.at);
	await waitFor("the parent to record the child's outcome", () => outcomeRecorded(run), run);

	const paneClosed = await waitUntil(() => (childRemoved(run) ? true : undefined), undefined, PANE_CLOSE_TIMEOUT_MS);

	await waitFor("the parent to settle", () => (isIdle(parentEvents(run)) ? true : undefined), run);
	const parent = findParent(run);
	const child = childSession(run, agent);
	const pings = customEntries(parent.events, "subagent_ping");
	const results = customEntries(parent.events, "subagent_result");
	const shutdown = readAgentEvents(run.markers, agent).find((event) => event.event === "shutdown");
	const waitedMs = shutdown && start.asked ? shutdown.at - start.asked.at : undefined;
	const replies = messageCalls(parent.events);
	const content = pings[0] ? resultText(pings[0]) : "";

	checks.check(
		"while it waited the child was idle with its pane open and no sidecar",
		waitingNow(waiting) && waiting.runs === 0,
		JSON.stringify(waiting),
	);
	checks.check("the parent sent no reply", replies.length === 0, replies.length + " subagent_message calls");
	checks.check(
		"the child's run ended at the reply deadline, counted from the question",
		waitedMs !== undefined && waitedMs >= (SHORT_DEADLINE_S - 1) * 1000 && waitedMs < (SHORT_DEADLINE_S + 30) * 1000,
		waitedMs + " ms from the question call to the child's shutdown",
	);
	checks.check(
		'the parent\'s result is one "needs input" with the question, and no completed, failed or timed-out result',
		pings.length === 1 && results.length === 0 && pings[0].details?.message?.startsWith(QUESTION) === true,
		JSON.stringify({
			pings: pings.length,
			results: results.map((entry) => entry.details?.status),
			message: pings[0]?.details?.message,
		}),
	);
	checks.check(
		"the parent's message says the child needs help, not that it timed out",
		content.includes("needs help") && !/timed out|timeout/i.test(content),
		content,
	);
	checks.check(
		"the child's terminal was shown in a tab of its own and removed",
		childShownInOwnTab(run) && paneClosed === true,
		childTerminalsDetail(run),
	);
	checks.record(
		"pair",
		classifyPair(withoutParentHold(parent.events), childToolNames(run.markers, agent), CHILD_TOOLS),
	);

	return {
		parent,
		child,
		summary: {
			...start,
			wait: waiting,
			waitedMs,
			ping: pings[0]?.details ?? null,
			pingContent: content,
			...timelines(run, { parent, child }),
		},
	};
}

async function scenarioParentGone(_ctx, run, checks, scenario) {
	const { agent } = scenario;
	const start = await askAndSettle(run, checks, scenario);
	await waitFor(
		"the parent to hold in parent_hold",
		() => parentEvents(run).find((event) => event.event === "parent_hold_started"),
		run,
	);
	await waitFor(
		"the child's footer to show the wait",
		() => (waitFacts(run, scenario, start.settled.at).footerWaits ? true : undefined),
		run,
		30_000,
	);
	const before = waitFacts(run, scenario, start.settled.at);
	const { misses } = await watchWait(run, scenario, start.settled.at, WAIT_WATCH_MS);

	checks.check(
		"before the kill the child is idle, its pane open, the exit sidecar absent, no subagent_done, no exit",
		waitingNow(before) && before.runs === 0 && misses.length === 0,
		JSON.stringify({ before, misses: misses.slice(0, 2) }),
	);
	const pid = parentPid(run);

	if (pid === undefined || !isPidAlive(pid))
		throw new Error("The parent's Pi is not running before the kill: pid " + pid);
	const sidecarPath = getSubagentExitSidecarPath(childSession(run, agent).file);
	const sidecarBeforeKill = existsSync(sidecarPath);
	const killedAt = Date.now();
	process.kill(pid, "SIGKILL");

	const parentDied = await waitUntil(() => (isPidAlive(pid) ? undefined : true), undefined, PROCESS_EXIT_TIMEOUT_MS);

	await waitFor("the child's exit sidecar", () => (existsSync(sidecarPath) ? true : undefined), run, 60_000);
	const sidecarAt = statSync(sidecarPath).mtimeMs;
	const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));

	const childPids = readSessionMarkers(run.markers, agent).map((marker) => marker.pid);

	const childExited = await waitUntil(
		() => (childPids.every((childPid) => !isPidAlive(childPid)) ? true : undefined),
		undefined,
		PARENT_GONE_LIMIT_MS + PROCESS_EXIT_TIMEOUT_MS,
	);

	const killToExitMs = Date.now() - killedAt;
	const tabOpenAfterExit = listedChildTerminals(run).length > 0;

	const parent = findParent(run);
	const child = childSession(run, agent);
	const shutdowns = readAgentEvents(run.markers, agent).filter((event) => event.event === "shutdown");
	const shutdown = shutdowns.find((event) => event.at >= killedAt);
	const killToShutdownMs = shutdown ? shutdown.at - killedAt : undefined;
	const killToSidecarMs = Math.round(sidecarAt - killedAt);
	const results = customEntries(parent.events, "subagent_result");
	const pings = customEntries(parent.events, "subagent_ping");
	const message = readJsonString(sidecar?.message) ?? "";

	checks.check(
		"the SIGKILL ended the parent's Pi process",
		parentDied === true,
		"pid " + pid + (parentDied === true ? " gone" : " still running"),
	);
	checks.check(
		"the child's run ended once, after the kill and within " + PARENT_GONE_LIMIT_MS / 1000 + " s of it",
		shutdowns.length === 1 && killToShutdownMs !== undefined && killToShutdownMs < PARENT_GONE_LIMIT_MS,
		killToShutdownMs + " ms from the kill to the child's shutdown; " + shutdowns.length + " shutdowns",
	);
	checks.check(
		"the child's exit sidecar was written after the kill and within " + PARENT_GONE_LIMIT_MS / 1000 + " s of it",
		!sidecarBeforeKill && killToSidecarMs < PARENT_GONE_LIMIT_MS,
		killToSidecarMs + " ms from the kill to the sidecar write",
	);
	checks.check(
		"the wait did not end at the reply deadline (" + DEFAULT_DEADLINE_S + " s after the question)",
		shutdown !== undefined &&
			start.asked !== undefined &&
			shutdown.at - start.asked.at < (DEFAULT_DEADLINE_S / 2) * 1000,
		shutdown && start.asked ? shutdown.at - start.asked.at + " ms from the question to the shutdown" : "",
	);
	checks.check(
		'the exit sidecar is a "needs input" ping whose message starts with the question',
		sidecar?.type === "ping" && message.startsWith(QUESTION),
		JSON.stringify(sidecar),
	);
	checks.check(
		"no completed result: no subagent_done call and no subagent_result in the parent's session",
		!toolCallNames(child.events).includes("subagent_done") && results.length === 0,
		results.length + " subagent_result, " + pings.length + " subagent_ping",
	);
	checks.check(
		"the child's Pi process exited within " + PARENT_GONE_LIMIT_MS / 1000 + " s of the kill",
		childPids.length === 1 && childExited === true && killToExitMs < PARENT_GONE_LIMIT_MS,
		killToExitMs + " ms from the kill to the exit, as polled; pids " + childPids.join(","),
	);
	checks.record("kill to sidecar write (ms)", killToSidecarMs);
	checks.record("child terminal still listed after its Pi exited (only a live parent removes it)", tabOpenAfterExit);
	checks.record(
		"pair",
		classifyPair(withoutParentHold(parent.events), childToolNames(run.markers, agent), CHILD_TOOLS),
	);

	return {
		parent,
		child,
		summary: {
			...start,
			wait: before,
			parentPid: pid,
			killedAt,
			sidecarAt,
			killToSidecarMs,
			killToShutdownMs,
			killToExitMs,
			tabOpenAfterExit,
			sidecarPath,
			sidecar,
			...timelines(run, { parent, child }),
		},
	};
}

async function typeReload(run, scenario, pane) {
	const since = Date.now();

	const reloaded = () =>
		readAgentEvents(run.markers, scenario.agent).find(
			(event) => event.event === "shutdown" && event.reason === "reload" && event.at >= since,
		);

	submit(pane, "/reload");
	const deadline = Date.now() + 30_000;
	let enters = 0;

	/* oxlint-disable no-await-in-loop -- Sequential on purpose: Enter again when the command menu took the first one; poll fast to catch the reload window */
	while (Date.now() < deadline) {
		if (enters > 0) pressKeys(pane, "enter");
		enters += 1;
		const settle = Date.now() + 4000;

		while (Date.now() < settle) {
			const event = reloaded();

			if (event) return { event, enters };
			await delay(RELOAD_POLL_MS);
		}
	}
	/* oxlint-enable no-await-in-loop */

	throw new Error("The child never reloaded:\n" + getScreen(pane));
}

function reloadFacts(run, scenario, since) {
	const events = readAgentEvents(run.markers, scenario.agent).filter((event) => event.at >= since);
	const marker = readSessionMarkers(run.markers, scenario.agent)[0];

	return {
		reloadShutdowns: events.filter((event) => event.event === "shutdown" && event.reason === "reload").length,
		otherShutdowns: events.filter((event) => event.event === "shutdown" && event.reason !== "reload").length,
		markerReason: marker?.reason ?? null,
		processes: readSessionMarkers(run.markers, scenario.agent).length,
	};
}

async function scenarioReloadAnswer(_ctx, run, checks, scenario) {
	const start = await askAndSettle(run, checks, scenario);
	await waitFor(
		"the parent to hold in parent_hold",
		() => parentEvents(run).find((event) => event.event === "parent_hold_started"),
		run,
	);
	await waitFor(
		"the child's footer to show the wait",
		() => (waitFacts(run, scenario, start.settled.at).footerWaits ? true : undefined),
		run,
		30_000,
	);
	const pane = childPane(run);

	if (!pane) throw new Error("The child's pane is gone before the reload.");
	const reloadedAt = Date.now();
	const { enters } = await typeReload(run, scenario, pane);
	await waitFor(
		"the child's footer to show the wait after the reload",
		() => (waitFacts(run, scenario, reloadedAt).footerWaits ? true : undefined),
		run,
		30_000,
	);
	const after = waitFacts(run, scenario, reloadedAt);
	const { misses } = await watchWait(run, scenario, reloadedAt, WAIT_WATCH_MS);
	const reload = reloadFacts(run, scenario, reloadedAt);

	checks.check(
		"the child reloaded in the same process (a reload shutdown, a reload session start, no other end)",
		reload.reloadShutdowns === 1 &&
			reload.otherShutdowns === 0 &&
			reload.markerReason === "reload" &&
			reload.processes === 1,
		JSON.stringify(reload),
	);
	checks.record("Enter presses /reload took", enters);
	checks.check(
		"after the reload the child waits again: footer, pane open, no sidecar, no run, no outcome",
		waitingNow(after) && after.runs === 0 && misses.length === 0,
		JSON.stringify({ after, misses: misses.slice(0, 2) }),
	);
	const releasedAt = Date.now();
	releaseParent(run);
	const answered = await checkAnswered(run, checks, scenario, start, releasedAt);

	return {
		parent: answered.parent,
		child: answered.child,
		summary: {
			...start,
			reload,
			enters,
			afterReload: after,
			releasedAt,
			...answered,
			parent: undefined,
			child: undefined,
			...timelines(run, answered),
		},
	};
}

async function scenarioReloadWindow(_ctx, run, checks, scenario) {
	const { agent, code } = scenario;
	const start = await askAndSettle(run, checks, scenario);
	await waitFor(
		"the child's footer to show the wait",
		() => (waitFacts(run, scenario, start.settled.at).footerWaits ? true : undefined),
		run,
		30_000,
	);
	await waitFor("the parent to settle after the question", () => (isIdle(parentEvents(run)) ? true : undefined), run);
	const pane = childPane(run);

	if (!pane) throw new Error("The child's pane is gone before the reload.");
	const marker = childSession(run, agent).marker;
	const childInbox = inboxPathForSession(marker.sessionEnv);
	const answerId = createLetterId();
	holdReload(run.markers, agent);
	const reloadedAt = Date.now();
	const { event: shutdown, enters } = await typeReload(run, scenario, pane);

	const held = await waitFor(
		"the fixture to hold the reload",
		() => childEventsAfter(run, agent, "reload-hold-start", shutdown.at - 1)[0],
		run,
		30_000,
	);

	publishLetter(
		{ label: scenario.name, inbox: childInbox },
		{ inbox: marker.parentInbox, name: "root", agent: "", cwd: run.workDir },
		{ kind: "note", body: "The code word is " + code + ".", replyTo: start.questionId },
		answerId,
	);
	const publishedAt = Date.now();
	const answerReceipt = join(childInbox, "receipts", answerId + ".json");

	await holdsFor(
		() => listPendingLetters(childInbox).some((name) => name.includes(answerId)) && !existsSync(answerReceipt),
		{ windowMs: RELOAD_WINDOW_HOLD_MS, intervalMs: POLL_MS / 5 },
	);
	const pendingInWindow = listPendingLetters(childInbox).some((name) => name.includes(answerId));
	const receiptInWindow = existsSync(answerReceipt);
	const releasedAt = Date.now();
	releaseReload(run.markers, agent);

	const holdEnd = await waitFor(
		"the fixture to end the reload hold",
		() => childEventsAfter(run, agent, "reload-hold-end", held.at - 1)[0],
		run,
		30_000,
	);

	const receipt = await waitFor(
		"the child's receipt for the answer",
		() => takeReceipt(childInbox, answerId),
		run,
		60_000,
	);

	await waitFor("the parent to record the child's result", () => outcomeRecorded(run), run);

	const paneClosed = await waitUntil(() => (childRemoved(run) ? true : undefined), undefined, PANE_CLOSE_TIMEOUT_MS);

	await waitFor("the parent to settle", () => (isIdle(parentEvents(run)) ? true : undefined), run);
	const parent = findParent(run);
	const child = childSession(run, agent);
	const reload = reloadFacts(run, scenario, reloadedAt);
	const replies = envelopeEntries(child.events).filter((entry) => entry.details?.replyTo === start.questionId);

	const seen = readAgentEvents(run.markers, agent).some(
		(event) => event.event === "context-envelope" && event.letterId === answerId,
	);

	const runsAfter = childEventsAfter(run, agent, "agent_start", publishedAt);
	const results = customEntries(parent.events, "subagent_result");
	const pings = customEntries(parent.events, "subagent_ping");
	const report = lastAssistantText(child.events);

	checks.check(
		"the child reloaded in the same process (a reload shutdown, a reload session start, no other end before the answer)",
		reload.reloadShutdowns === 1 && reload.markerReason === "reload" && reload.processes === 1,
		JSON.stringify(reload),
	);
	checks.check(
		"the answer landed inside the reload window: written while the reload was held after the old runtime's shutdown, and still unclaimed with no receipt when the reload went on",
		shutdown.at <= held.at &&
			held.at <= publishedAt &&
			publishedAt + RELOAD_WINDOW_HOLD_MS <= releasedAt &&
			pendingInWindow &&
			!receiptInWindow &&
			holdEnd.reason === "released",
		JSON.stringify({
			shutdownAt: shutdown.at,
			heldAt: held.at,
			publishedAt,
			releasedAt,
			pendingInWindow,
			receiptInWindow,
			holdEnd: holdEnd.reason,
		}),
	);
	checks.record("Enter presses /reload took", enters);
	checks.check(
		"the answer's receipt names the wait it ends in the waiting child",
		receipt.verdict === "accepted" &&
			receipt.detail === `waiting for your answer to ${start.questionId}; this reply ends its wait`,
		JSON.stringify(receipt),
	);
	checks.check(
		"the child shows the answer once (relation parent) and its model saw it",
		replies.length === 1 && replies[0].details?.letterId === answerId && seen,
		replies.length + " envelopes",
	);
	checks.check(
		"the answer started a run in the child",
		runsAfter.length >= 1,
		runsAfter.length + " child runs after the answer",
	);
	checks.check(
		'the parent records one result for the child, completed, and no "needs input"',
		results.length === 1 && results[0].details?.status === "completed" && pings.length === 0,
		results.map((entry) => entry.details?.status).join(", ") + "; " + pings.length + " subagent_ping",
	);
	checks.check("the child's report quotes the code word", report.includes(code), report);
	checks.check(
		"the child's terminal was shown in a tab of its own and removed after its report",
		childShownInOwnTab(run) && paneClosed === true,
		childTerminalsDetail(run),
	);
	checks.record(
		"pair",
		classifyPair(withoutParentHold(parent.events), childToolNames(run.markers, agent), CHILD_TOOLS),
	);

	return {
		parent,
		child,
		summary: {
			...start,
			reload,
			enters,
			window: { shutdownAt: shutdown.at, heldAt: held.at, publishedAt, releasedAt, pendingInWindow, receiptInWindow },
			answerId,
			receipt,
			report,
			...timelines(run, { parent, child }),
		},
	};
}

async function scenarioOff(_ctx, run, checks, scenario) {
	const { agent } = scenario;

	releaseParent(run);
	releaseAgent(run.markers, agent);
	await prompt(run, launchPrompt(run, scenario));
	await waitFor("the parent to record the child's result", () => outcomeRecorded(run), run);

	const paneClosed = await waitUntil(() => (childRemoved(run) ? true : undefined), undefined, PANE_CLOSE_TIMEOUT_MS);

	await waitFor("the parent to settle", () => (isIdle(parentEvents(run)) ? true : undefined), run);
	const parent = findParent(run);
	const child = childSession(run, agent);
	const tools = readActiveTools(run.markers, agent, child.marker?.pid);
	const report = lastAssistantText(child.events);
	const results = customEntries(parent.events, "subagent_result");
	const pings = customEntries(parent.events, "subagent_ping");

	checks.check("the child ran with messaging off", child.marker?.messagingOff === true);
	checks.check(
		"the child has no subagent_message tool",
		tools !== undefined && !tools.all.includes(SUBAGENT_MESSAGE),
		JSON.stringify(tools?.active ?? null),
	);
	checks.check(
		"the child never called subagent_message",
		childMessageResults(run, agent).length === 0 && messageCalls(child.events).length === 0,
	);
	checks.check(
		'the parent records one result for the child, completed, and no "needs input"',
		results.length === 1 && results[0].details?.status === "completed" && pings.length === 0,
		results.map((entry) => entry.details?.status).join(", ") + "; " + pings.length + " subagent_ping",
	);
	checks.check("the child ended with a report", report.trim().length > 0, report);
	checks.check(
		"the child's terminal was shown in a tab of its own and removed after its report",
		childShownInOwnTab(run) && paneClosed === true,
		childTerminalsDetail(run),
	);
	checks.record(
		"pair",
		classifyPair(withoutParentHold(parent.events), childToolNames(run.markers, agent), CHILD_TOOLS),
	);

	return { parent, child, summary: { report, tools, ...timelines(run, { parent, child }) } };
}

async function scenarioNoAutoExitNote(_ctx, run, checks, scenario) {
	const { agent, code } = scenario;
	const start = await askAndSettle(run, checks, scenario);
	await waitFor(
		"the parent to hold in parent_hold",
		() => parentEvents(run).find((event) => event.event === "parent_hold_started"),
		run,
	);
	const { samples } = await watchWait(run, scenario, start.settled.at, WAIT_WATCH_MS);
	const idle = samples.every((facts) => facts.tabOpen && !facts.shutdown && facts.runs === 0 && !facts.outcome);

	checks.check(
		"while the question is open the child is idle with its pane open (no run, no exit, no outcome) and holds for the answer: its footer shows the wait and the wait is declared",
		idle && samples.every((facts) => facts.footerWaits && facts.declared === true),
		JSON.stringify({ last: samples.at(-1), samples: samples.length }),
	);
	const releasedAt = Date.now();
	releaseParent(run);

	const reply = await waitFor(
		"the parent's reply to be accepted",
		() => messageCalls(findParent(run).events).find((call) => call.result?.details?.verdict === "accepted"),
		run,
	);

	const childRun = await waitUntil(
		() => childEventsAfter(run, agent, "agent_start", releasedAt)[0],
		undefined,
		OPEN_RUN_TIMEOUT_MS,
	);

	const childSettled = childRun
		? await waitUntil(() => childEventsAfter(run, agent, "agent_settled", childRun.at)[0], undefined, STEP_TIMEOUT_MS)
		: undefined;

	await waitFor("the parent to settle after its reply", () => (isIdle(parentEvents(run)) ? true : undefined), run);
	const child = childSession(run, agent);
	const replyId = reply.result?.details?.messageId;
	const replyText = reply.result ? resultText(reply.result) : "";
	const replies = envelopeEntries(child.events).filter((entry) => entry.details?.replyTo === start.questionId);

	const seen = readAgentEvents(run.markers, agent).some(
		(event) => event.event === "context-envelope" && event.letterId === replyId,
	);

	const report = lastAssistantText(child.events);
	const pids = readSessionMarkers(run.markers, agent).map((marker) => marker.pid);

	const openBeforeClose =
		pids.length === 1 &&
		(await holdsFor(() => isPidAlive(pids[0]) && childPane(run) !== undefined && outcomeRecorded(run) === undefined, {
			windowMs: WAIT_WATCH_MS,
			intervalMs: POLL_MS,
		}));

	const afterAnswer = waitFacts(run, scenario, releasedAt);

	checks.check(
		"the parent's reply names the question in reply_to and passes no kind (a note)",
		reply.args.reply_to === start.questionId && reply.args.kind === undefined,
		JSON.stringify(reply.args),
	);
	checks.check(
		"the child shows one reply to its question: kind note, relation parent, reply_to the question id",
		replies.length === 1 &&
			replies[0].details?.kind === "note" &&
			replies[0].details?.relation === "parent" &&
			replies[0].details?.letterId === replyId,
		JSON.stringify(replies.map((entry) => entry.details)),
	);
	checks.check(
		"the child starts a run after the release",
		childRun !== undefined,
		childEventsAfter(run, agent, "agent_start", releasedAt).length +
			" child runs within " +
			OPEN_RUN_TIMEOUT_MS / 1000 +
			" s of the release",
	);
	checks.check("the child's model saw the reply", seen);
	checks.check(
		"the reply's receipt names the wait it ends in the waiting child",
		replyText.includes(`waiting for your answer to ${start.questionId}; this reply ends its wait`),
		replyText,
	);
	checks.check(
		"the child's next assistant text quotes the code word",
		childSettled !== undefined && report.includes(code),
		report,
	);
	checks.check(
		"the child stays open for " +
			WAIT_WATCH_MS / 1000 +
			" s after its answer (auto-exit off): its Pi process runs, its pane is open, no result reaches the parent, no subagent_done",
		openBeforeClose && !toolCallNames(child.events).includes("subagent_done"),
		"pids " + pids.join(","),
	);
	checks.check(
		"the answer ended the hold: with its pane still open, the child's footer no longer shows the wait",
		afterAnswer.tabOpen && afterAnswer.footer !== "" && !afterAnswer.footerWaits,
		afterAnswer.footer || "(no footer read: the screen had no footer rule)",
	);

	const pane = childPane(run);

	const closedAt = Date.now();

	if (pane) closePaneOf(pane);
	const paneClosed = await waitUntil(() => (childRemoved(run) ? true : undefined), undefined, PANE_CLOSE_TIMEOUT_MS);

	const childExited = await waitUntil(
		() => (pids.every((pid) => !isPidAlive(pid)) ? true : undefined),
		undefined,
		PROCESS_EXIT_TIMEOUT_MS * 4,
	);

	await waitFor("the parent to settle after the close", () => (isIdle(parentEvents(run)) ? true : undefined), run);
	const parent = findParent(run);

	checks.check(
		"the scenario closed the child's pane, its terminal is gone and its Pi process exited",
		pane !== undefined && paneClosed === true && childExited === true,
		JSON.stringify({ pane, paneClosed, childExited, pids }),
	);
	checks.record("the parent's reply", { args: reply.args, result: replyText });
	checks.record(
		"parent outcome entries after the close",
		customEntries(parent.events, "subagent_result")
			.concat(customEntries(parent.events, "subagent_ping"))
			.map((entry) => ({ type: entry.customType, status: entry.details?.status ?? null })),
	);
	checks.record(
		"pair",
		classifyPair(withoutParentHold(parent.events), childToolNames(run.markers, agent), CHILD_TOOLS),
	);

	return {
		parent,
		child,
		summary: {
			...start,
			waitSample: samples.at(-1),
			releasedAt,
			replyId,
			replyText,
			childRunAt: childRun?.at ?? null,
			closedAt,
			footerAfterAnswer: afterAnswer.footer,
			report,
			...timelines(run, { parent, child }),
		},
	};
}

function withoutParentHold(entries) {
	return entries.map((entry) =>
		entry.type === "message" && Array.isArray(entry.message?.content)
			? {
					...entry,
					message: {
						...entry.message,
						content: entry.message.content.filter((part) => !(part.type === "toolCall" && part.name === "parent_hold")),
					},
				}
			: entry,
	);
}

function timelines(run, sessions) {
	return {
		parentEvents: parentEvents(run),
		parentTimeline: timeline(sessions.parent.events),
		childTimeline: timeline(sessions.child.events),
	};
}

function writeScenarioAgents(ctx) {
	const body = [
		"You are a probe in a live test. You need a code word that only your parent knows.",
		"",
		"1. Call the hold_step tool exactly once. It prepares your task.",
		'2. If you have a subagent_message tool: call it once with to "parent", kind "question" and message "' +
			QUESTION +
			'". Then end your turn at once with the one line "WAITING FOR THE CODE WORD.": call no other tool, and do not try to wait in any other way.',
		'   If you have no subagent_message tool: reply with the one line "CODE WORD: UNKNOWN" and stop.',
		'3. When a message from your parent gives you the code word, reply with one line: "CODE WORD: " followed by the code word.',
		"4. When the operator asks you something before that, answer in one line and end your turn.",
	].join("\n");

	const interactive = { mode: "interactive", async: "true", "auto-exit": "true" };

	writeAgent(
		ctx.agentsDir,
		WAIT_AGENT,
		agentFrontmatter(ctx, WAIT_AGENT, "Live interactive probe that waits for its parent's answer.", interactive),
		body,
	);
	writeAgent(
		ctx.agentsDir,
		DEADLINE_AGENT,
		agentFrontmatter(ctx, DEADLINE_AGENT, "Live interactive probe with a short reply deadline.", {
			...interactive,
			"reply-deadline": String(SHORT_DEADLINE_S),
		}),
		body,
	);
	writeAgent(
		ctx.agentsDir,
		OPEN_AGENT,
		agentFrontmatter(ctx, OPEN_AGENT, "Live interactive probe without auto-exit that asks its parent.", {
			...interactive,
			"auto-exit": "false",
			"idle-timeout": String(OPEN_IDLE_BUDGET_S),
		}),
		body,
	);
	writeAgent(
		ctx.agentsDir,
		IDLE_AGENT,
		agentFrontmatter(ctx, IDLE_AGENT, "Live interactive probe with an idle budget shorter than its wait.", {
			...interactive,
			"idle-timeout": String(IDLE_BUDGET_S),
		}),
		body,
	);
}

function killIfRunning(pid) {
	try {
		process.kill(pid, "SIGKILL");
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
	}
}

async function killScenarioProcesses(run, scenario) {
	const pids = [parentPid(run), ...readSessionMarkers(run.markers, scenario.agent).map((marker) => marker.pid)].filter(
		(pid) => pid !== undefined,
	);

	const killed = pids.filter((pid) => isPidAlive(pid));

	for (const pid of killed) killIfRunning(pid);
	await waitUntil(() => (pids.some((pid) => isPidAlive(pid)) ? undefined : true), undefined, PROCESS_EXIT_TIMEOUT_MS);

	return { pids, killed, surviving: pids.filter((pid) => isPidAlive(pid)) };
}

async function watchChildTerminals(run, stop) {
	/* oxlint-disable no-await-in-loop -- Polling is sequential by nature */
	while (!stop.done) {
		if (run.parentTerminal) recordChildTerminals(run);
		await delay(POLL_MS);
	}
	/* oxlint-enable no-await-in-loop */
}

const RUNNERS = {
	answer: scenarioAnswer,
	takeover: scenarioTakeover,
	deadline: scenarioDeadline,
	"parent-gone": scenarioParentGone,
	"reload-answer": scenarioReloadAnswer,
	"reload-window": scenarioReloadWindow,
	off: scenarioOff,
	"idle-answer": scenarioIdleAnswer,
	"no-auto-exit-note": scenarioNoAutoExitNote,
};

async function runScenario(ctx, space, name) {
	const scenario = SCENARIOS[name];

	const run = {
		marker: "LIVE_WAIT_ANSWER_" + name + "_" + Date.now(),
		workDir: join(ctx.tmpRoot, "work", name),
		sessionDir: join(ctx.tmpRoot, "sessions", name),
		markers: join(ctx.tmpRoot, "markers", name),
		logDir: join(ctx.tmpRoot, "logs", name),
		parentFixture: join(ctx.tmpRoot, "parent-fixture-" + name + ".ts"),
		parentTerminal: "",
		parentTab: "",
		childTerminals: new Map(),
	};

	for (const dir of [run.workDir, run.sessionDir, run.markers, run.logDir]) mkdirSync(dir, { recursive: true });
	writeParentFixture(run.parentFixture, run.logDir);
	const checks = createChecks(name);
	const stop = { done: false };
	const watcher = watchChildTerminals(run, stop);
	const startedAt = Date.now();
	let result = { parent: undefined, child: undefined, summary: {} };

	console.log("\n== " + name + " (" + ctx.model + ") ==");

	try {
		const { tab, terminal } = await space.newTab(name);
		run.parentTab = tab;
		run.parentTerminal = terminal;
		await startParent(ctx, space, run, scenario.messaging);
		result = await RUNNERS[name](ctx, run, checks, scenario);
	} catch (error) {
		checks.check("scenario ran to the end", false, error instanceof Error ? error.message : String(error));
	} finally {
		stop.done = true;
		await watcher;
		releaseParent(run);
		releaseAll(run.markers);
		const leftovers = await killScenarioProcesses(run, scenario);

		checks.check(
			"no process the scenario started survives its cleanup",
			leftovers.surviving.length === 0,
			JSON.stringify(leftovers),
		);
	}

	const failed = checks.results.filter((entry) => entry.ok === false);
	const outcome = failed.length === 0 ? "pass" : "fail";
	const seconds = Math.round((Date.now() - startedAt) / 1000);

	saveEvidence(
		"herdr-" + name,
		{ scenario: name, model: ctx.model, outcome, seconds, ...result.summary, checks: checks.results },
		{
			parent: result.parent?.file ?? findParent(run).file,
			child: result.child?.file ?? childSession(run, scenario.agent).file,
			"child-exit": result.summary.sidecarPath,
			"parent-events": join(run.logDir, "parent-events.jsonl"),
			"subagent-trace": join(ctx.tmpRoot, "subagent-trace.log"),
		},
		run.markers,
	);

	return { scenario: name, outcome, seconds, failed: failed.map((entry) => entry.name) };
}

async function main() {
	if (process.env.PI_SUBAGENT_ALLOW_LIVE_WINDOWS !== "1" || !process.env.PI_SUBAGENT_LIVE_MODEL) {
		console.log(
			"SKIP " +
				SCRIPT_NAME +
				": set PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking]. No Herdr spaces or terminals were created.",
		);

		return;
	}

	const names = process.argv.slice(2);
	const known = Object.keys(SCENARIOS);

	for (const name of names) {
		if (!known.includes(name))
			throw new Error("Unknown scenario " + JSON.stringify(name) + "; choose from " + known.join(", ") + ".");
	}

	const ctx = setup("herdr-wait-answer");
	const rows = [];

	try {
		prepareMatrixRoot(ctx);
		writeScenarioAgents(ctx);
		await withHerdrAppSpace(
			{ script: SCRIPT_NAME, name: "pi-subagents-wait-answer-" + Date.now().toString(36), folder: ctx.tmpRoot, ctx },
			async (space) => {
				for (const name of names.length > 0 ? names : known) {
					// oxlint-disable-next-line no-await-in-loop -- Scenarios share one test space and one config root; they run one after another
					rows.push(await runScenario(ctx, space, name));
				}
			},
		);
	} finally {
		ctx.cleanup();
	}

	for (const row of rows)
		console.log(
			row.scenario +
				" | " +
				row.outcome +
				" | " +
				row.seconds +
				" s" +
				(row.failed.length ? " | " + row.failed.join("; ") : ""),
		);

	if (rows.some((row) => row.outcome !== "pass")) process.exitCode = 1;
}

await main();
