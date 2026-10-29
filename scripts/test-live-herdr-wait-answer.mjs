#!/usr/bin/env node
/**
 * Live TUI test of ticket 14 (ADR 0006, "Questions"): an interactive
 * auto-exit child that asked its idle parent a question stays open, with no
 * work left, until the answer comes. The pi -p form (subagent_wait_answer in
 * a background child) is test-e2e-live-wait-answer.mjs.
 *
 * The child (mode interactive, auto-exit true) first holds in hold_step (the
 * child fixture's tool) until the parent's launch run has settled, so its
 * question finds the parent idle; it then asks once with subagent_message
 * (kind "question") and ends its turn. The parent is a TUI
 * Pi in a Herdr tab; the question wakes it, and it calls parent_hold (a
 * fixture tool that holds until the harness releases it) before it answers,
 * so the harness can watch the child wait.
 *
 * - answer: the child is idle, its tab is open, its footer shows the wait,
 *   and no exit sidecar exists while the question is open. The harness then
 *   releases the parent, whose reply wakes the child; the child reports the
 *   code word and its tab closes. Asserted: the question accepted (idle
 *   parent), one parent run between the question and the release (the wake),
 *   the wait (pane open, no sidecar, no subagent_done, no shutdown), the reply
 *   receipt "waiting for your answer to m-…; this reply ends its wait", one
 *   reply envelope that the child's model saw, a child run after the reply, the parent's result
 *   "completed" with no "needs input", the tab closed.
 * - takeover: the same start; the harness presses Escape in the child's pane
 *   during the wait (operator takeover). Asserted: the footer says auto-exit
 *   is disabled and no outcome follows in a 15 s window. The harness types
 *   /auto-exit, then a prompt; the run that prompt starts ends normally while
 *   the question is open and the deadline has not passed, so the child waits
 *   again (README "Waiting for the answer"; ADR 0006 takeover row: the
 *   normal-end rules apply again). The harness then releases the parent; the
 *   reply wakes the child, and it completes.
 * - deadline: an agent file with reply-deadline: 20 and a parent told to
 *   ignore questions. Asserted: no reply, the child's run ends about 20 s
 *   after it asked, the parent gets one "needs input" (subagent_ping) with
 *   the question and no completed or failed result (never a timeout), and
 *   the child's tab closes.
 * - parent-gone: the answer start; while the child waits, the harness
 *   SIGKILLs the parent's Pi process (a SIGKILL skips the parent's shutdown
 *   policy, so the child outlives it). Asserted: the child's run ends within
 *   10 s of the kill, long before its 600 s default reply deadline (its
 *   parent-presence watch, README "Waiting for the answer"); its exit sidecar
 *   is a "needs input" ping whose message starts with the question; no
 *   subagent_done and no completed result; its Pi process exits within 10 s.
 *   Its tab stays open (only the parent closes a child's tab), so the harness
 *   closes it and kills what is left. Recorded: the time from the kill to the
 *   sidecar write.
 * - reload-answer: the answer start; the harness types /reload in the
 *   waiting child's pane. Asserted: one reload shutdown and a reload session
 *   start in the same process, then the wait again (footer with the original
 *   deadline, pane open, no sidecar, no run, no outcome). The parent's answer
 *   then wakes the child, and it completes.
 * - reload-window: the answer arrives inside the reload. The fixture holds the
 *   reload after the old runtime's shutdown handlers ran (the child extension
 *   loads before it); the harness writes the parent's answer, checks that no
 *   receiver claims it for longer than the inbox poll, and then lets the
 *   reload go on, so the new runtime's start finds the answer waiting in the
 *   inbox. Asserted: the receipt "waiting for your answer to m-…; this reply
 *   ends its wait", one envelope the model saw, a child run, a completed
 *   result with no "needs input", the tab closed.
 * - off: the control with PI_SUBAGENT_DISABLE_MESSAGING=1 for the parent and
 *   so for the child: no subagent_message tool, no question, a completed
 *   result, the tab closes.
 * - idle-answer: the answer start with an agent file that sets idle-timeout:
 *   20; the harness holds the parent for longer than that budget. Asserted:
 *   every sample across the budget shows the wait and the child's declared
 *   wait beside its session (<session>.wait; README "Waiting for the answer"),
 *   so the parent's interactive clock never stops the pane child; then the
 *   answer checks, and the declaration is gone after the child's report. A
 *   checkout before the declared wait closes the child's tab at the budget
 *   with a time-limit result.
 *
 * Every agent file is written before the parent starts (the parent reads its
 * agent catalog at session start); the config root drops the copied theme
 * setting; prompts are submitted after startup, with Enter re-sent until the
 * session records them. Built like test-live-herdr-question.mjs, with
 * live-comms-matrix-common.mjs (child fixture, session readers, evidence).
 * PI_SUBAGENT_LIVE_EVIDENCE_DIR receives a summary, the sessions and the
 * fixture logs per scenario.
 *
 * Needs Herdr and a model: PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1
 * PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] node scripts/test-live-herdr-wait-answer.mjs [answer] [takeover] [deadline] [parent-gone] [reload-answer] [reload-window] [off]
 * Run it with the PI_SUBAGENT_* variables of an enclosing subagent unset.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { publishLetter } from "../src/runtime/message-sender.ts";
import { isProcessAlive } from "../src/runtime/tree-members.ts";
import { getSubagentExitSidecarPath } from "../src/session/exit-sidecar.ts";
import { createLetterId, inboxPathForSession, listPendingLetters, takeReceipt } from "../src/session/inbox.ts";
import { isJsonObject, readJsonString } from "../src/session/session-json.ts";
import {
	agentFrontmatter,
	childToolNames,
	classifyPair,
	createChecks,
	envelopeEntries,
	extensionSource,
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
import {
	getUserText,
	listJsonlFiles,
	parseJsonl,
	rootIsolationBlankAssignments,
	rootIsolationUnsetFlags,
	setup,
	writeAgent,
} from "./live-test-common.mjs";
import { acquireLiveWindowLock } from "./live-test-guard.mjs";
import { sleep } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-wait-answer";

const STEP_TIMEOUT_MS = 240_000;

/** How long an auto-exit interactive child's tab may stay open after the parent recorded its result. */
const PANE_CLOSE_TIMEOUT_MS = 60_000;

/** How long the harness watches a waiting child before it lets the parent answer. */
const WAIT_WATCH_MS = 8000;

/** How long the harness watches the child after Escape: no automatic outcome may follow. */
const TAKEOVER_WATCH_MS = 15_000;

/** The deadline agent's reply-deadline, in seconds. */
const SHORT_DEADLINE_S = 20;

/** The reply deadline of an agent that sets none (DEFAULT_REPLY_DEADLINE_SECONDS in src/runtime/reply-deadline.ts). */
const DEFAULT_DEADLINE_S = 600;

/** How soon after the parent's SIGKILL the waiting child's run must end: two 2 s presence readings and the shutdown. */
const PARENT_GONE_LIMIT_MS = 10_000;

/** How long a SIGKILLed or exiting process may take to disappear from the process table. */
const PROCESS_EXIT_TIMEOUT_MS = 5000;

/** The longest the parent's fixture holds when the harness never releases it. */
const PARENT_HOLD_LIMIT_MS = 300_000;

const POLL_MS = 500;

const WAIT_AGENT = "wait-pane-child";

const DEADLINE_AGENT = "wait-deadline-child";

const IDLE_AGENT = "wait-idle-child";

/** The idle budget of idle-answer: above one model turn, below the parent hold that covers it. */
const IDLE_BUDGET_S = 20;

/** How long idle-answer watches the wait: past the idle budget, so a kill at the budget would be sampled. */
const IDLE_WATCH_MS = (IDLE_BUDGET_S + 4) * 1000;

const QUESTION = "What is the code word?";

const WAIT_STATUS = "Waiting for your parent's answer to";

const TAKEOVER_STATUS = "Auto-exit disabled";

/** The rule line above the Pi TUI footer. */
const FOOTER_RULE = "────";

/** How often the harness looks for the reload shutdown. */
const RELOAD_POLL_MS = 20;

/**
 * How long the answer waits in the held reload window before the harness lets
 * the reload go on: longer than the receiver's 1 s inbox poll, so a receiver
 * that still ran would have claimed it.
 */
const RELOAD_WINDOW_HOLD_MS = 2500;

/** What the operator types into the child's pane after /auto-exit in the takeover scenario. */
const OPERATOR_PROMPT = "Operator check: has your parent answered yet? Reply in one line.";

/** The tools a child uses for its scenario; any other makes the pair "auxiliary" (scripts/AGENTS.md). */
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
};

function shellQuote(value) {
	return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

function runHerdr(args) {
	return execFileSync("herdr", args, { encoding: "utf8", timeout: 10_000 });
}

function herdrResult(operation, args) {
	const envelope = JSON.parse(runHerdr(args));

	if (envelope?.error) throw new Error("herdr " + operation + " failed: " + JSON.stringify(envelope.error));

	if (!isJsonObject(envelope?.result)) throw new Error("herdr " + operation + " returned no result");

	return envelope.result;
}

function closeQuiet(kind, id) {
	if (!id) return;

	try {
		execFileSync("herdr", [kind, "close", id], { stdio: "ignore", timeout: 10_000 });
	} catch {}
}

function listTabs() {
	const result = herdrResult("tab list", ["tab", "list"]);

	return Array.isArray(result.tabs) ? result.tabs : [];
}

/** The ids of the Herdr tabs whose label names the child (its launch name or its agent). */
function childTabIds(scenario) {
	return listTabs()
		.filter((tab) =>
			[scenario.name, scenario.agent].some((needle) => (readJsonString(tab?.label) ?? "").includes(needle)),
		)
		.map((tab) => readJsonString(tab.tab_id))
		.filter(Boolean);
}

/** The pane of the child's tab, or undefined once the tab is gone. */
function childPane(scenario) {
	const tabs = childTabIds(scenario);
	const panes = herdrResult("pane list", ["pane", "list"]).panes;

	return (Array.isArray(panes) ? panes : [])
		.map((pane) => (tabs.includes(pane?.tab_id) ? readJsonString(pane.pane_id) : undefined))
		.find(Boolean);
}

function getScreen(paneId, source = "recent") {
	try {
		return runHerdr(["pane", "read", paneId, "--source", source, "--lines", "100", "--format", "text"]);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** The parent's fixture: its run events in parent-events.jsonl, and parent_hold, released by parent-hold.release. */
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

/** The parent Pi's pid, from its fixture's session start. */
function parentPid(run) {
	return parentEvents(run).find((event) => event.event === "session_start")?.pid;
}

function releaseParent(run) {
	writeFileSync(join(run.logDir, "parent-hold.release"), String(Date.now()));
}

function isIdle(events) {
	return events.length === 0 || events.at(-1)?.event === "agent_settled" || events.at(-1)?.event === "session_start";
}

function buildParentCommand(ctx, run, messaging) {
	const env = [
		rootIsolationBlankAssignments(),
		"PI_SUBAGENT_DISABLE_AMBIENT_AWARENESS=1",
		"PI_SUBAGENT_MUX=herdr",
		"PI_SUBAGENT_HERDR_PLACEMENT=tab",
		"PI_SUBAGENT_DISABLE_MESSAGING=" + (messaging ? "" : "1"),
		"PI_CODING_AGENT_DIR=" + shellQuote(ctx.configDir),
		"PI_ARTIFACT_PROJECT_ROOT=" + shellQuote(join(ctx.tmpRoot, "artifacts")),
		"PI_SUBAGENT_LIVE_MARKERS=" + shellQuote(run.markers),
	].join(" ");

	const args = [
		"pi",
		"--model",
		shellQuote(ctx.model),
		"--no-approve",
		"--no-extensions",
		"-e",
		shellQuote(extensionSource),
		"-e",
		shellQuote(run.parentFixture),
		"--session-dir",
		shellQuote(run.sessionDir),
		"--no-context-files",
	];

	return "cd " + shellQuote(run.workDir) + " && env " + rootIsolationUnsetFlags() + " " + env + " " + args.join(" ");
}

async function waitFor(what, step, run, timeoutMs = STEP_TIMEOUT_MS) {
	const value = await waitUntil(step, undefined, timeoutMs);

	if (value === undefined) throw new Error("Timed out waiting for " + what + ".\n" + getScreen(run.parentPane));

	return value;
}

function findParent(run) {
	for (const file of existsSync(run.sessionDir) ? listJsonlFiles(run.sessionDir) : []) {
		const events = parseJsonl(file);

		if (getUserText(events).includes(run.marker)) return { file, events };
	}

	return { file: undefined, events: [] };
}

/** Type text into a pane and press Enter until recorded() says the session took it. */
async function submit(pane, text, recorded) {
	runHerdr(["pane", "send-text", pane, text]);
	await sleep(500);
	const deadline = Date.now() + 60_000;

	// Sequential on purpose: each round re-sends Enter, then watches one window for the prompt to land.
	/* oxlint-disable no-await-in-loop -- intentional sequential retry */
	while (Date.now() < deadline) {
		runHerdr(["pane", "send-keys", pane, "Enter"]);
		const settle = Date.now() + 8000;

		while (Date.now() < settle) {
			await sleep(POLL_MS);

			if (recorded()) return;
		}
	}
	/* oxlint-enable no-await-in-loop */

	throw new Error("The pane never took " + JSON.stringify(text) + ":\n" + getScreen(pane));
}

/** Type a prompt into the idle parent. */
async function prompt(run, text) {
	await waitFor("the parent to be idle", () => (isIdle(parentEvents(run)) ? true : undefined), run);
	await submit(run.parentPane, text, () => getUserText(findParent(run).events).includes(text));
}

/** The parent's only prompt: launch the child, answer (or ignore) its question, never resume or relaunch it. */
function launchPrompt(run, scenario) {
	const answer = scenario.answers
		? 'When that subagent asks you a question, first call the parent_hold tool once (it returns when you may answer), then answer the question once with subagent_message: to "' +
			scenario.name +
			'", reply_to the id of its question, and message "The code word is ' +
			scenario.code +
			'.". Then end your turn.'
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

/** The child's session from its fixture marker (the first process of its agent). */
function childSession(run, agent) {
	const marker = readSessionMarkers(run.markers, agent)[0];

	return { marker, file: marker?.sessionEnv, events: marker ? parseJsonl(marker.sessionEnv) : [] };
}

/** The child's subagent_message results, oldest first, from its fixture log. */
function childMessageResults(run, agent) {
	return readAgentEvents(run.markers, agent).filter((event) => event.event === "message-result");
}

function customEntries(events, customType) {
	return events.filter((event) => event.type === "custom_message" && event.customType === customType);
}

/** The subagent_message calls a session made, with their arguments and result. */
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

/** The parent's own inbox, beside its session file (ADR 0006, "Transport"). */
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

/** The child's fixture events of one kind after an instant. */
function childEventsAfter(run, agent, name, after) {
	return readAgentEvents(run.markers, agent).filter((event) => event.event === name && event.at > after);
}

/**
 * The footer of a Pi TUI screen: the lines below its last rule. Statuses show
 * there; the conversation above can still quote a status text in a
 * notification after the status is gone.
 */
function footerOf(screen) {
	const lines = screen.split("\n");
	const rule = lines.findLastIndex((line) => line.startsWith(FOOTER_RULE));

	return rule === -1 ? "" : lines.slice(rule + 1).join("\n");
}

/**
 * What the harness sees of a child that should wait: its tab, its pane's
 * footer, its exit sidecar, and its fixture log since an instant.
 */
function waitFacts(run, scenario, since) {
	const child = childSession(run, scenario.agent);
	const pane = childPane(scenario);
	const footer = pane ? footerOf(getScreen(pane, "visible")) : "";
	const events = readAgentEvents(run.markers, scenario.agent).filter((event) => event.at > since);

	return {
		tabOpen: childTabIds(scenario).length > 0,
		pane,
		footer,
		footerWaits: footer.includes(WAIT_STATUS),
		footerTakeover: footer.includes(TAKEOVER_STATUS),
		sidecar: child.file ? existsSync(getSubagentExitSidecarPath(child.file)) : undefined,
		// The child declares its hold to the parent's idle clock while the hold lasts (src/tools/answer-hold.ts).
		declared: child.file ? existsSync(child.file + ".wait") : undefined,
		// A /reload shuts the old runtime down and goes on; only another shutdown is an end.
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

/** Watch the waiting child for a while: every sample must show the wait. Returns the samples, and those that did not. */
async function watchWait(run, scenario, since, durationMs) {
	const samples = [];
	const misses = [];
	const end = Date.now() + durationMs;

	// Polling is sequential by nature.
	/* oxlint-disable no-await-in-loop -- intentional polling */
	while (Date.now() < end) {
		const facts = waitFacts(run, scenario, since);
		samples.push(facts);

		if (!waitingNow(facts) || facts.runs > 0) misses.push(facts);
		await sleep(POLL_MS * 2);
	}
	/* oxlint-enable no-await-in-loop */

	return { samples, misses };
}

/** Launch, the question, the parent's wake into parent_hold, and the child's first settle after the question. */
async function askAndSettle(run, checks, scenario) {
	const { agent } = scenario;

	await prompt(run, launchPrompt(run, scenario));
	// The child holds in hold_step until the parent's launch run has settled, so its question finds the parent idle.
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
	checks.check(
		"the tool told the interactive child to end its turn and wait",
		question.text?.includes("end your turn: this session stays open until the answer arrives") === true,
	);

	return { question, questionId: question.details?.messageId, asked, settled };
}

/** The checks after a reply woke the child and it completed. */
async function checkAnswered(run, checks, scenario, start, releasedAt) {
	const { agent, code } = scenario;

	const reply = await waitFor(
		"the parent's reply to be accepted",
		() => messageCalls(findParent(run).events).find((call) => call.result?.details?.verdict === "accepted"),
		run,
	);

	await waitFor("the parent to record the child's result", () => outcomeRecorded(run), run);

	const paneClosed = await waitUntil(
		() => (childTabIds(scenario).length === 0 ? true : undefined),
		undefined,
		PANE_CLOSE_TIMEOUT_MS,
	);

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
		"the child's tab closed after its report",
		run.childTabs.length > 0 && paneClosed === true,
		"tabs " + run.childTabs.join(","),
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

/** answer: the child waits with its pane open; the parent's reply wakes it; it completes. */
function scenarioAnswer(ctx, run, checks, scenario) {
	return answerAfterWatch(ctx, run, checks, scenario, WAIT_WATCH_MS);
}

/**
 * idle-answer: the answer flow with an idle budget shorter than the wait. The
 * child's declared hold keeps the parent's interactive clock from stopping it.
 */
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

/** The answer flow: the wait is watched for `watchMs`, then the parent is released and the answer checked. */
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

/** takeover: Escape during the wait, no outcome while the operator holds the pane, /auto-exit, a prompt, the wait again, the answer. */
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
	const pane = childPane(scenario);

	if (!pane) throw new Error("The child's pane is gone before the takeover.");
	const escapedAt = Date.now();
	runHerdr(["pane", "send-keys", pane, "esc"]);
	await waitFor(
		"the child's footer to show the takeover",
		() => (waitFacts(run, scenario, escapedAt).footerTakeover ? true : undefined),
		run,
		15_000,
	);
	const end = Date.now() + TAKEOVER_WATCH_MS;
	const samples = [];

	// Polling is sequential by nature.
	/* oxlint-disable no-await-in-loop -- intentional polling */
	while (Date.now() < end) {
		samples.push(waitFacts(run, scenario, escapedAt));
		await sleep(POLL_MS * 2);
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

	await submit(pane, "/auto-exit", () => (waitFacts(run, scenario, escapedAt).footerTakeover ? undefined : true));
	checks.check(
		"/auto-exit re-armed the normal-end rules (the takeover footer is gone)",
		!waitFacts(run, scenario, escapedAt).footerTakeover,
	);

	const promptedAt = Date.now();
	await submit(pane, OPERATOR_PROMPT, () =>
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

/** deadline: nobody answers; at reply-deadline the run ends as "needs input" with the question, never as a timeout. */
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

	const paneClosed = await waitUntil(
		() => (childTabIds(scenario).length === 0 ? true : undefined),
		undefined,
		PANE_CLOSE_TIMEOUT_MS,
	);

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
		"the child's tab closed",
		run.childTabs.length > 0 && paneClosed === true,
		"tabs " + run.childTabs.join(","),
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

/**
 * parent-gone: the harness SIGKILLs the parent's Pi while the child waits; the
 * child's parent-presence watch ends its run as "needs input" within seconds,
 * not at its reply deadline.
 */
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

	if (pid === undefined || !isProcessAlive(pid))
		throw new Error("The parent's Pi is not running before the kill: pid " + pid);
	const sidecarPath = getSubagentExitSidecarPath(childSession(run, agent).file);
	const sidecarBeforeKill = existsSync(sidecarPath);
	const killedAt = Date.now();
	process.kill(pid, "SIGKILL");

	const parentDied = await waitUntil(
		() => (isProcessAlive(pid) ? undefined : true),
		undefined,
		PROCESS_EXIT_TIMEOUT_MS,
	);

	await waitFor("the child's exit sidecar", () => (existsSync(sidecarPath) ? true : undefined), run, 60_000);
	const sidecarAt = statSync(sidecarPath).mtimeMs;
	const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));

	const childPids = readSessionMarkers(run.markers, agent).map((marker) => marker.pid);

	const childExited = await waitUntil(
		() => (childPids.every((childPid) => !isProcessAlive(childPid)) ? true : undefined),
		undefined,
		PARENT_GONE_LIMIT_MS + PROCESS_EXIT_TIMEOUT_MS,
	);

	const killToExitMs = Date.now() - killedAt;
	// The parent closes an interactive child's tab when it records the outcome (src/runtime/interactive-watch.ts);
	// a dead parent never does, so the pane's shell outlives the child's Pi, and the harness closes the tab.
	const tabOpenAfterExit = childTabIds(scenario).length > 0;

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
	checks.record("child tab still open after its Pi exited (only a live parent closes it)", tabOpenAfterExit);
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

/**
 * Type /reload into the waiting child's pane; returns the old runtime's reload
 * shutdown event and how many Enter presses it took.
 */
async function typeReload(run, scenario, pane) {
	const since = Date.now();

	const reloaded = () =>
		readAgentEvents(run.markers, scenario.agent).find(
			(event) => event.event === "shutdown" && event.reason === "reload" && event.at >= since,
		);

	runHerdr(["pane", "send-text", pane, "/reload"]);
	await sleep(500);
	const deadline = Date.now() + 30_000;
	let enters = 0;

	// Sequential on purpose: Enter again when the command menu took the first one; poll fast to catch the reload window.
	/* oxlint-disable no-await-in-loop -- intentional sequential retry */
	while (Date.now() < deadline) {
		runHerdr(["pane", "send-keys", pane, "Enter"]);
		enters += 1;
		const settle = Date.now() + 4000;

		while (Date.now() < settle) {
			const event = reloaded();

			if (event) return { event, enters };
			await sleep(RELOAD_POLL_MS);
		}
	}
	/* oxlint-enable no-await-in-loop */

	throw new Error("The child never reloaded:\n" + getScreen(pane));
}

/** The reload facts: one reload shutdown and the new runtime's session start, in the same process. */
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

/** reload-answer: /reload in the waiting child's pane; the hold comes back; the parent's answer then wakes the child. */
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
	const pane = childPane(scenario);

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

/** reload-window: the harness writes the parent's answer while the fixture holds the reload between the old and the new runtime. */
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
	const pane = childPane(scenario);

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
	await sleep(RELOAD_WINDOW_HOLD_MS);
	const pendingInWindow = listPendingLetters(childInbox).some((name) => name.includes(answerId));
	const receiptInWindow = existsSync(join(childInbox, "receipts", answerId + ".json"));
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

	const paneClosed = await waitUntil(
		() => (childTabIds(scenario).length === 0 ? true : undefined),
		undefined,
		PANE_CLOSE_TIMEOUT_MS,
	);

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
		"the child's tab closed after its report",
		run.childTabs.length > 0 && paneClosed === true,
		"tabs " + run.childTabs.join(","),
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

/** off: messaging off, so the child has no tool, cannot ask, and ends with its report. */
async function scenarioOff(_ctx, run, checks, scenario) {
	const { agent } = scenario;

	releaseParent(run);
	// Nothing will answer: the child's hold returns at once.
	releaseAgent(run.markers, agent);
	await prompt(run, launchPrompt(run, scenario));
	await waitFor("the parent to record the child's result", () => outcomeRecorded(run), run);

	const paneClosed = await waitUntil(
		() => (childTabIds(scenario).length === 0 ? true : undefined),
		undefined,
		PANE_CLOSE_TIMEOUT_MS,
	);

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
		"the child's tab closed after its report",
		run.childTabs.length > 0 && paneClosed === true,
		"tabs " + run.childTabs.join(","),
	);
	checks.record(
		"pair",
		classifyPair(withoutParentHold(parent.events), childToolNames(run.markers, agent), CHILD_TOOLS),
	);

	return { parent, child, summary: { report, tools, ...timelines(run, { parent, child }) } };
}

/** The parent's session without its parent_hold calls: a harness tool, not the child's work, for classifyPair. */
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

/**
 * Every agent the scenarios launch, written before any parent starts: Pi reads
 * the agent catalog at session start, so a file written later is "not found".
 */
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
		// ESRCH: it exited between the liveness check and the kill.
		if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
	}
}

/**
 * After the tabs closed: SIGKILL every scenario process still running (the
 * parent's Pi, every process of the child's agent) and wait until none runs.
 * A SIGKILLed parent never ran its shutdown policy, so nothing else ends the
 * child.
 */
async function killScenarioProcesses(run, scenario) {
	const pids = [parentPid(run), ...readSessionMarkers(run.markers, scenario.agent).map((marker) => marker.pid)].filter(
		(pid) => pid !== undefined,
	);

	const killed = pids.filter((pid) => isProcessAlive(pid));

	for (const pid of killed) killIfRunning(pid);
	await waitUntil(
		() => (pids.some((pid) => isProcessAlive(pid)) ? undefined : true),
		undefined,
		PROCESS_EXIT_TIMEOUT_MS,
	);

	return { pids, killed, surviving: pids.filter((pid) => isProcessAlive(pid)) };
}

/** Remember the child's tab as soon as it opens, so the close can be checked against it. */
async function watchChildTabs(run, scenario, stop) {
	// Polling is sequential by nature.
	/* oxlint-disable no-await-in-loop -- intentional polling */
	while (!stop.done) {
		for (const id of childTabIds(scenario)) {
			if (!run.childTabs.includes(id)) run.childTabs.push(id);
		}

		await sleep(POLL_MS);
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
};

async function runScenario(ctx, name) {
	const scenario = SCENARIOS[name];

	const run = {
		marker: "LIVE_WAIT_ANSWER_" + name + "_" + Date.now(),
		workDir: join(ctx.tmpRoot, "work", name),
		sessionDir: join(ctx.tmpRoot, "sessions", name),
		markers: join(ctx.tmpRoot, "markers", name),
		logDir: join(ctx.tmpRoot, "logs", name),
		parentFixture: join(ctx.tmpRoot, "parent-fixture-" + name + ".ts"),
		parentPane: "",
		parentTab: "",
		childTabs: [],
	};

	for (const dir of [run.workDir, run.sessionDir, run.markers, run.logDir]) mkdirSync(dir, { recursive: true });
	writeParentFixture(run.parentFixture, run.logDir);
	const checks = createChecks(name);
	const stop = { done: false };
	const watcher = watchChildTabs(run, scenario, stop);
	const startedAt = Date.now();
	let result = { parent: undefined, child: undefined, summary: {} };

	console.log("\n== " + name + " (" + ctx.model + ") ==");

	try {
		const created = herdrResult("tab create", [
			"tab",
			"create",
			"--cwd",
			run.workDir,
			"--label",
			run.marker,
			"--no-focus",
		]);

		run.parentPane = created.root_pane?.pane_id ?? created.pane?.pane_id ?? "";
		run.parentTab = created.tab?.tab_id ?? "";

		if (!run.parentPane || !run.parentTab)
			throw new Error("Herdr did not create the parent tab: " + JSON.stringify(created));
		runHerdr(["pane", "run", run.parentPane, buildParentCommand(ctx, run, scenario.messaging)]);
		await waitFor(
			"the parent Pi to start",
			() => (/escape interrupt|ctrl\+o|Model scope:/.test(getScreen(run.parentPane)) ? true : undefined),
			run,
			30_000,
		);
		result = await RUNNERS[name](ctx, run, checks, scenario);
	} catch (error) {
		checks.check("scenario ran to the end", false, error instanceof Error ? error.message : String(error));
	} finally {
		stop.done = true;
		await watcher;
		releaseParent(run);
		releaseAll(run.markers);

		for (const id of childTabIds(scenario)) closeQuiet("tab", id);
		closeQuiet("tab", run.parentTab);
		closeQuiet("pane", run.parentPane);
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
		},
		run.markers,
	);

	return { scenario: name, outcome, seconds, failed: failed.map((entry) => entry.name) };
}

/**
 * The copied settings name the user's theme, but the config root carries no
 * themes folder, so the TUI would print "Failed to load theme". Drop the key:
 * the default theme renders the same text the harness reads.
 */
function dropCopiedTheme(ctx) {
	const settings = join(ctx.configDir, "settings.json");

	if (!existsSync(settings)) return;
	const value = JSON.parse(readFileSync(settings, "utf8"));

	if (!isJsonObject(value) || !("theme" in value)) return;
	delete value.theme;
	writeFileSync(settings, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
}

async function main() {
	if (process.env.PI_SUBAGENT_ALLOW_LIVE_WINDOWS !== "1" || !process.env.PI_SUBAGENT_LIVE_MODEL) {
		console.log(
			"SKIP " +
				SCRIPT_NAME +
				": set PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking]. No Herdr surfaces were created.",
		);

		return;
	}

	const names = process.argv.slice(2);
	const known = Object.keys(SCENARIOS);

	for (const name of names) {
		if (!known.includes(name))
			throw new Error("Unknown scenario " + JSON.stringify(name) + "; choose from " + known.join(", ") + ".");
	}

	const status = JSON.parse(runHerdr(["status", "server", "--json"]));

	if (status.running !== true || status.compatible !== true)
		throw new Error("Herdr server is not ready: " + JSON.stringify(status));
	const releaseLock = acquireLiveWindowLock(SCRIPT_NAME);
	const ctx = setup("herdr-wait-answer");
	const rows = [];

	try {
		prepareMatrixRoot(ctx);
		dropCopiedTheme(ctx);
		writeScenarioAgents(ctx);

		for (const name of names.length > 0 ? names : known) {
			// Scenarios share one Herdr server and one config root; they run one after another.
			// oxlint-disable-next-line no-await-in-loop
			rows.push(await runScenario(ctx, name));
		}
	} finally {
		releaseLock();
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
