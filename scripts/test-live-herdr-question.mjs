#!/usr/bin/env node
/**
 * Live TUI test of ticket 08 (ADR 0006, "Questions"): a child asks its idle
 * parent a question and gets the answer while it keeps working (the live
 * path). The pi -p form, where the parent waits for the child and the question
 * takes the ask-and-end path, is test-e2e-live-question.mjs.
 *
 * - live-background: an idle TUI parent in a tab of a Herdr app test space
 *   launches an async background child (a hidden herdr-core terminal). The
 *   child needs a code word that only the parent knows: it calls
 *   subagent_message (kind "question", to "parent"), then keeps working in
 *   hold_step (a fixture tool that holds until the harness releases
 *   it). The question wakes the idle parent; the parent's model answers with
 *   subagent_message (reply_to the question's id). Once the parent's reply is
 *   accepted, the harness releases the hold; the child's receiver shows the
 *   reply, which closes the open question, and the child ends with a report
 *   that quotes the code word. Asserted: one question, accepted (not declined),
 *   recorded once by the parent; one parent run between the question and the
 *   release (the wake); one reply envelope in the child (reply_to the question
 *   id) that its model saw; the parent's result for the child is "completed"
 *   with no "needs input" message; no letter left in the parent's inbox.
 * - live-interactive: the same flow with an interactive auto-exit child
 *   (mode interactive, auto-exit true) in a tab of its own
 *   (PI_SUBAGENT_HERDR_PLACEMENT=tab); also asserted: the child's terminal was
 *   shown as a pane in another tab than the parent's, and Pi removed it after
 *   its report (README "herdr-core children").
 * - off-background: the control with PI_SUBAGENT_DISABLE_MESSAGING=1 for the
 *   parent and so for the child. The child has no subagent_message tool, never
 *   asks, and ends with its report; the parent's result is "completed".
 *
 * Every agent file is written before the parent starts (the parent reads its
 * agent catalog at session start); the config root drops the copied theme
 * setting; prompts are submitted after startup, with Enter re-sent until the
 * parent's session records them. Building blocks: live-comms-matrix-common.mjs
 * (the child fixture with hold_step and its event log, session readers,
 * evidence) and live-test-herdr-app.mjs (one test space in the running Herdr
 * app; each scenario starts its TUI parent in a new tab of that space, and the
 * space and every terminal below it are removed afterwards).
 * PI_SUBAGENT_LIVE_EVIDENCE_DIR receives a summary, the sessions and the
 * fixture logs per scenario.
 *
 * Needs the running Herdr app (herdr-core and herdr-app on PATH) and a model:
 * PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] node scripts/test-live-herdr-question.mjs [live-background] [live-interactive] [off-background]
 * Run it with the PI_SUBAGENT_* variables of an enclosing subagent unset.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { isProcessAlive } from "../src/runtime/tree-members.ts";
import { isJsonObject } from "../src/session/session-json.ts";
import {
	agentFrontmatter,
	childToolNames,
	classifyPair,
	createChecks,
	envelopeEntries,
	lastAssistantText,
	prepareMatrixRoot,
	readActiveTools,
	readAgentEvents,
	readSessionMarkers,
	releaseAll,
	resultText,
	saveEvidence,
	SUBAGENT_MESSAGE,
	timeline,
	toolResults,
	waitUntil,
} from "./live-comms-matrix-common.mjs";
import { getUserText, listJsonlFiles, parseJsonl, setup, writeAgent } from "./live-test-common.mjs";
import {
	descendantTerminals,
	isShownPane,
	pressKeys,
	readScreen,
	submit,
	terminalFacts,
	withHerdrAppSpace,
} from "./live-test-herdr-app.mjs";
import { sleep } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-question";

const STEP_TIMEOUT_MS = 240_000;

/** How long an auto-exit interactive child's terminal may stay listed after the parent recorded its result. */
const PANE_CLOSE_TIMEOUT_MS = 60_000;

const POLL_MS = 500;

const BACKGROUND_AGENT = "question-bg-child";

const PANE_AGENT = "question-pane-child";

const QUESTION = "What is the code word?";

/** The tools a child uses for its scenario; any other makes the pair `auxiliary` (scripts/AGENTS.md). */
const CHILD_TOOLS = [SUBAGENT_MESSAGE, "hold_step"];

/** One scenario: the agent it launches, the launch name, the code word only the parent knows, messaging on or off. */
const SCENARIOS = {
	"live-background": { agent: BACKGROUND_AGENT, name: "ask-bg", code: `PLOVER-${process.pid}`, messaging: true },
	"live-interactive": { agent: PANE_AGENT, name: "ask-pane", code: `DUNLIN-${process.pid}`, messaging: true },
	"off-background": { agent: BACKGROUND_AGENT, name: "ask-off", code: `GODWIT-${process.pid}`, messaging: false },
};

/** The child terminals below the parent's terminal that the scenario has seen so far, with the facts they were first seen with. */
function recordChildTerminals(run) {
	for (const address of descendantTerminals(run.parentTerminal)) {
		if (run.childTerminals.has(address)) continue;
		const facts = terminalFacts(address);

		if (facts) run.childTerminals.set(address, facts);
	}
}

/** The seen child terminals that herdr-core still lists (live or finished). */
function listedChildTerminals(run) {
	return [...run.childTerminals.keys()].filter((address) => terminalFacts(address) !== undefined);
}

function getScreen(terminal) {
	if (!terminal) return "(no parent terminal yet)";

	try {
		return readScreen(terminal, { history: 100 });
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** The parent's fixture: its run events in `parent-events.jsonl`, to count wakes. */
function writeParentFixture(path, logDir) {
	writeFileSync(
		path,
		`import { appendFileSync } from "node:fs";
import { join } from "node:path";
const logFile = join(${JSON.stringify(logDir)}, "parent-events.jsonl");
const log = (entry) => appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + "\\n");
export default function (pi) {
  if (process.env.PI_SUBAGENT_SESSION) return;
  pi.on("session_start", (event) => log({ event: "session_start", reason: event?.reason ?? null, pid: process.pid }));
  pi.on("agent_start", () => log({ event: "agent_start" }));
  pi.on("agent_settled", (event) => log({ event: "agent_settled", aborted: event?.aborted === true }));
}
`,
		"utf8",
	);
}

function parentEvents(run) {
	const file = join(run.logDir, "parent-events.jsonl");

	return existsSync(file) ? parseJsonl(file) : [];
}

function isIdle(events) {
	return events.length === 0 || events.at(-1)?.event === "agent_settled" || events.at(-1)?.event === "session_start";
}

/** The parent Pi's pid, from its fixture's session start. */
function parentPid(run) {
	return parentEvents(run).find((event) => event.event === "session_start")?.pid;
}

/** Start the parent's TUI Pi in the scenario's tab; resolves once it reports idle. */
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

	if (value === undefined) throw new Error(`Timed out waiting for ${what}.\n${getScreen(run.parentTerminal)}`);

	return value;
}

function findParent(run) {
	for (const file of existsSync(run.sessionDir) ? listJsonlFiles(run.sessionDir) : []) {
		const events = parseJsonl(file);

		if (getUserText(events).includes(run.marker)) return { file, events };
	}

	return { file: undefined, events: [] };
}

/** Type a prompt into the idle parent and press Enter until its session records it. */
async function prompt(run, text) {
	await waitFor("the parent to be idle", () => (isIdle(parentEvents(run)) ? true : undefined), run);
	submit(run.parentTerminal, text);
	const deadline = Date.now() + 60_000;
	let first = true;

	// Sequential on purpose: each round re-sends Enter, then watches one window for the prompt to land.
	/* oxlint-disable no-await-in-loop -- intentional sequential retry */
	while (Date.now() < deadline) {
		if (!first) pressKeys(run.parentTerminal, "enter");
		first = false;
		const settle = Date.now() + 8000;

		while (Date.now() < settle) {
			await sleep(POLL_MS);

			if (getUserText(findParent(run).events).includes(text)) return;
		}
	}
	/* oxlint-enable no-await-in-loop */

	throw new Error(`The parent never took the prompt:\n${getScreen(run.parentTerminal)}`);
}

/** The parent's only prompt: launch the child, answer its question once, never resume or relaunch it. */
function launchPrompt(run, scenario) {
	return [
		`${run.marker}: call subagent once with name "${scenario.name}", agent "${scenario.agent}", title "${scenario.name}", and task "Follow your built-in instructions.". Then end your turn.`,
		`When that subagent asks you a question, answer it once with subagent_message: to "${scenario.name}", reply_to the id of its question, and message "The code word is ${scenario.code}.". Then end your turn.`,
		"When that subagent finishes, do not resume or relaunch it; end your turn.",
	].join(" ");
}

/** The child's session from its fixture marker (the first process of its agent). */
function childSession(run, agent) {
	const marker = readSessionMarkers(run.markers, agent)[0];

	return { marker, file: marker?.sessionEnv, events: marker ? parseJsonl(marker.sessionEnv) : [] };
}

/** The child's `subagent_message` results, oldest first, from its fixture log. */
function childMessageResults(run, agent) {
	return readAgentEvents(run.markers, agent).filter((event) => event.event === "message-result");
}

function customEntries(events, customType) {
	return events.filter((event) => event.type === "custom_message" && event.customType === customType);
}

/** The `subagent_message` calls a session made, with their arguments and result. */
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

/** The parent's own inbox, beside its session file (ADR 0006, "Transport"). */
function parentInboxLetters(parentFile) {
	const inbox = `${parentFile}.inbox`;

	return { pending: letterNames(inbox), claimed: letterNames(join(inbox, "claimed")) };
}

function letterNames(folder) {
	return existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".json")) : [];
}

/** The parent's final-result checks shared by every scenario: one completion, no "needs input". */
function checkCompleted(checks, parent) {
	const results = customEntries(parent.events, "subagent_result");
	const pings = customEntries(parent.events, "subagent_ping");

	checks.check(
		"the parent records one result for the child, completed",
		results.length === 1 && results[0].details?.status === "completed",
		results.map((entry) => entry.details?.status).join(", "),
	);
	checks.check(
		'no "needs input" outcome reached the parent',
		pings.length === 0,
		`${pings.length} subagent_ping messages`,
	);
}

/**
 * The live path: the question wakes the idle parent, the parent replies, the
 * harness releases the child's hold, the child shows the reply and completes.
 */
async function scenarioLive(_ctx, run, checks, scenario) {
	const { agent, code } = scenario;

	await prompt(run, launchPrompt(run, scenario));
	const question = await waitFor("the child's question receipt", () => childMessageResults(run, agent)[0], run);
	const questionId = question.details?.messageId;

	const asked = readAgentEvents(run.markers, agent).find(
		(event) => event.event === "tool-start" && event.tool === SUBAGENT_MESSAGE,
	);

	const reply = await waitFor(
		"the parent's reply to be accepted",
		() => messageCalls(findParent(run).events).find((call) => call.result?.details?.verdict === "accepted"),
		run,
	);

	const releasedAt = Date.now();

	releaseAll(run.markers);
	await waitFor(
		"the parent to record the child's result",
		() => {
			const events = findParent(run).events;

			return customEntries(events, "subagent_result").length + customEntries(events, "subagent_ping").length > 0
				? true
				: undefined;
		},
		run,
	);

	let paneClosed;

	if (agent === PANE_AGENT) {
		paneClosed = await waitUntil(
			() => {
				recordChildTerminals(run);

				return run.childTerminals.size > 0 && listedChildTerminals(run).length === 0 ? true : undefined;
			},
			undefined,
			PANE_CLOSE_TIMEOUT_MS,
		);
	}

	await waitFor("the parent to settle", () => (isIdle(parentEvents(run)) ? true : undefined), run);
	const parent = findParent(run);
	const child = childSession(run, agent);
	const recordedQuestion = envelopeEntries(parent.events).filter((entry) => entry.details?.letterId === questionId);
	const replies = envelopeEntries(child.events).filter((entry) => entry.details?.replyTo === questionId);

	const wakes = parentEvents(run).filter(
		(event) => event.event === "agent_start" && asked && event.at >= asked.at && event.at <= releasedAt,
	);

	const questions = childMessageResults(run, agent).filter((event) => event.details?.kind === "question");
	const childQuestionCalls = messageCalls(child.events).filter((call) => call.args.kind === "question");
	const replyId = reply.result?.details?.messageId;

	const seen = readAgentEvents(run.markers, agent).some(
		(event) => event.event === "context-envelope" && event.letterId === replyId,
	);

	const report = lastAssistantText(child.events);
	const left = parent.file ? parentInboxLetters(parent.file) : undefined;

	checks.check(
		"the child's question was accepted (live path, not declined)",
		question.details?.verdict === "accepted" && question.details?.kind === "question",
		question.text,
	);
	checks.check(
		"the receipt says the idle parent takes a turn for it",
		question.text?.startsWith("Accepted by parent (idle;") === true,
		question.text,
	);
	checks.check(
		"the tool told the child its question is open",
		question.text?.includes("Your question is open") === true,
	);
	checks.check(
		"the parent records the question once (relation child, kind question)",
		recordedQuestion.length === 1 &&
			recordedQuestion[0].details?.relation === "child" &&
			recordedQuestion[0].details?.kind === "question",
		`${recordedQuestion.length} envelopes for ${questionId}`,
	);
	checks.check(
		"the question woke the idle parent once",
		wakes.length === 1,
		`${wakes.length} parent runs between the question and the release`,
	);
	checks.check(
		"the parent's reply names the question in reply_to",
		reply.args.reply_to === questionId,
		`reply_to ${reply.args.reply_to}, question ${questionId}`,
	);
	checks.check(
		"the child shows one reply to its question (relation parent)",
		replies.length === 1 && replies[0].details?.relation === "parent" && replies[0].details?.letterId === replyId,
		`${replies.length} envelopes with reply_to ${questionId}`,
	);
	checks.check("the child's model saw the reply", seen);
	checks.check(
		"the child asked one question only",
		questions.length === 1 && childQuestionCalls.length === 1,
		`${questions.length} question results, ${childQuestionCalls.length} question calls`,
	);
	checkCompleted(checks, parent);
	checks.check("the child's report quotes the code word", report.includes(code), report);
	checks.check(
		"no letter stays in the parent's inbox",
		left !== undefined && left.pending.length === 0 && left.claimed.length === 0,
		JSON.stringify(left),
	);

	if (agent === PANE_AGENT) {
		const shown = [...run.childTerminals.values()].filter(
			(facts) => isShownPane(facts) && facts.labels["herdr.tab"] !== run.parentTab,
		);

		checks.check(
			"the child's terminal was shown in a tab of its own and removed after its report",
			shown.length > 0 && paneClosed === true,
			`terminals ${JSON.stringify([...run.childTerminals].map(([address, facts]) => ({ address, labels: facts.labels })))}; listed now: ${listedChildTerminals(run).join(",") || "none"}`,
		);
	}

	checks.record("the parent's reply", { args: reply.args, result: reply.result ? resultText(reply.result) : null });
	checks.record("pair", classifyPair(parent.events, childToolNames(run.markers, agent), CHILD_TOOLS));

	return {
		parent,
		child,
		summary: {
			questionId,
			question,
			replyId,
			wakes: wakes.length,
			report,
			childTerminals: [...run.childTerminals.keys()],
			parentEvents: parentEvents(run),
			parentTimeline: timeline(parent.events),
			childTimeline: timeline(child.events),
		},
	};
}

/** The control: messaging off, so the child has no tool, cannot ask, and ends with its report. */
async function scenarioOff(_ctx, run, checks, scenario) {
	const { agent } = scenario;

	// Nothing will answer: the hold returns at once.
	releaseAll(run.markers);
	await prompt(run, launchPrompt(run, scenario));
	await waitFor(
		"the parent to record the child's result",
		() => {
			const events = findParent(run).events;

			return customEntries(events, "subagent_result").length + customEntries(events, "subagent_ping").length > 0
				? true
				: undefined;
		},
		run,
	);
	await waitFor("the parent to settle", () => (isIdle(parentEvents(run)) ? true : undefined), run);
	const parent = findParent(run);
	const child = childSession(run, agent);
	const tools = readActiveTools(run.markers, agent, child.marker?.pid);
	const report = lastAssistantText(child.events);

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
	checkCompleted(checks, parent);
	checks.check("the child ended with a report", report.trim().length > 0, report);
	checks.record("pair", classifyPair(parent.events, childToolNames(run.markers, agent), CHILD_TOOLS));

	return {
		parent,
		child,
		summary: { report, tools, parentEvents: parentEvents(run), parentTimeline: timeline(parent.events) },
	};
}

/**
 * Every agent the scenarios launch, written before any parent starts: Pi reads
 * the agent catalog at session start, so a file written later is "not found".
 */
function writeScenarioAgents(ctx) {
	const body = [
		"You are a probe in a live test. You need a code word that only your parent knows. Follow these steps exactly, one tool call at a time.",
		"",
		`1. Call subagent_message once with to "parent", kind "question" and message "${QUESTION}". If you have no subagent_message tool, skip this step.`,
		"2. Call the hold_step tool exactly once. It runs the long step of your task while your parent answers.",
		'3. Reply with one line: "CODE WORD: " followed by the code word from your parent\'s reply, or "CODE WORD: UNKNOWN" when no reply reached you.',
	].join("\n");

	writeAgent(
		ctx.agentsDir,
		BACKGROUND_AGENT,
		agentFrontmatter(ctx, BACKGROUND_AGENT, "Live probe that asks its parent a question.", { async: "true" }),
		body,
	);
	writeAgent(
		ctx.agentsDir,
		PANE_AGENT,
		agentFrontmatter(ctx, PANE_AGENT, "Live interactive probe that asks its parent a question.", {
			mode: "interactive",
			async: "true",
			"auto-exit": "true",
		}),
		body,
	);
}

/** Remember the child's terminal as soon as it opens, so its removal can be checked against it. */
async function watchChildTerminals(run, stop) {
	// Polling is sequential by nature.
	/* oxlint-disable no-await-in-loop -- intentional polling */
	while (!stop.done) {
		if (run.parentTerminal) recordChildTerminals(run);
		await sleep(POLL_MS);
	}
	/* oxlint-enable no-await-in-loop */
}

/** End the parent Pi: Ctrl+D as a person would, then SIGKILL when it is still running. */
async function stopParent(run, pi) {
	const pid = parentPid(run);

	if (pid === undefined || !isProcessAlive(pid)) return;
	pressKeys(run.parentTerminal, "ctrl+d");
	const exited = await pi.exited(15_000).catch(() => undefined);

	if (exited === undefined && isProcessAlive(pid)) process.kill(pid, "SIGKILL");
}

async function runScenario(ctx, space, name) {
	const scenario = SCENARIOS[name];

	const run = {
		marker: `LIVE_QUESTION_${name}_${Date.now()}`,
		workDir: join(ctx.tmpRoot, "work", name),
		sessionDir: join(ctx.tmpRoot, "sessions", name),
		markers: join(ctx.tmpRoot, "markers", name),
		logDir: join(ctx.tmpRoot, "logs", name),
		parentFixture: join(ctx.tmpRoot, `parent-fixture-${name}.ts`),
		parentTerminal: "",
		parentTab: "",
		childTerminals: new Map(),
	};

	for (const dir of [run.workDir, run.sessionDir, run.markers, run.logDir]) mkdirSync(dir, { recursive: true });
	writeParentFixture(run.parentFixture, run.logDir);
	const checks = createChecks(name);
	const stop = { done: false };
	const watcher = scenario.agent === PANE_AGENT ? watchChildTerminals(run, stop) : Promise.resolve();
	let pi;
	let result = { parent: undefined, child: undefined, summary: {} };

	console.log(`\n== ${name} (${ctx.model}) ==`);

	try {
		const { tab, terminal } = await space.newTab(name);
		run.parentTab = tab;
		run.parentTerminal = terminal;
		pi = await startParent(ctx, space, run, scenario.messaging);
		const runner = scenario.messaging ? scenarioLive : scenarioOff;

		result = await runner(ctx, run, checks, scenario);
	} catch (error) {
		checks.check("scenario ran to the end", false, error instanceof Error ? error.message : String(error));
	} finally {
		stop.done = true;
		await watcher;
		releaseAll(run.markers);

		// The space's cleanup removes this tab's terminals once every scenario has run.
		if (pi) await stopParent(run, pi);
	}

	const failed = checks.results.filter((entry) => entry.ok === false);
	const outcome = failed.length === 0 ? "pass" : "fail";

	saveEvidence(
		`herdr-${name}`,
		{ scenario: name, model: ctx.model, outcome, ...result.summary, checks: checks.results },
		{
			parent: result.parent?.file ?? findParent(run).file,
			child: result.child?.file,
			"parent-events": join(run.logDir, "parent-events.jsonl"),
		},
		run.markers,
	);

	return { scenario: name, outcome, failed: failed.map((entry) => entry.name) };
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
	writeFileSync(settings, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

async function main() {
	if (process.env.PI_SUBAGENT_ALLOW_LIVE_WINDOWS !== "1" || !process.env.PI_SUBAGENT_LIVE_MODEL) {
		console.log(
			`SKIP ${SCRIPT_NAME}: set PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking]. No Herdr spaces or terminals were created.`,
		);

		return;
	}

	const names = process.argv.slice(2);
	const known = Object.keys(SCENARIOS);

	for (const name of names) {
		if (!known.includes(name))
			throw new Error(`Unknown scenario ${JSON.stringify(name)}; choose from ${known.join(", ")}.`);
	}

	const ctx = setup("herdr-question");
	const rows = [];

	try {
		prepareMatrixRoot(ctx);
		dropCopiedTheme(ctx);
		writeScenarioAgents(ctx);
		await withHerdrAppSpace(
			{ script: SCRIPT_NAME, name: `pi-subagents-question-${Date.now().toString(36)}`, folder: ctx.tmpRoot, ctx },
			async (space) => {
				for (const name of names.length > 0 ? names : known) {
					// Scenarios share one test space and one config root; they run one after another.
					// oxlint-disable-next-line no-await-in-loop
					rows.push(await runScenario(ctx, space, name));
				}
			},
		);
	} finally {
		ctx.cleanup();
	}

	for (const row of rows)
		console.log(`${row.scenario} | ${row.outcome}${row.failed.length ? ` | ${row.failed.join("; ")}` : ""}`);

	if (rows.some((row) => row.outcome !== "pass")) process.exitCode = 1;
}

await main();
