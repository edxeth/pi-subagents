#!/usr/bin/env node
/**
 * Live TUI test of ticket 08 (ADR 0006, "Questions"): a child asks its idle
 * parent a question and gets the answer while it keeps working (the live
 * path). The pi -p form, where the parent waits for the child and the question
 * takes the ask-and-end path, is test-e2e-live-question.mjs.
 *
 * - live-background: an idle TUI parent in a Herdr tab launches an async
 *   background child. The child needs a code word that only the parent knows:
 *   it calls subagent_message (kind "question", to "parent"), then keeps
 *   working in hold_step (a fixture tool that holds until the harness releases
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
 *   (mode interactive, auto-exit true) in its own Herdr tab; also asserted:
 *   the child's tab closes after its report.
 * - off-background: the control with PI_SUBAGENT_DISABLE_MESSAGING=1 for the
 *   parent and so for the child. The child has no subagent_message tool, never
 *   asks, and ends with its report; the parent's result is "completed".
 *
 * Every agent file is written before the parent starts (the parent reads its
 * agent catalog at session start); the config root drops the copied theme
 * setting; prompts are submitted after startup, with Enter re-sent until the
 * parent's session records them. Building blocks: live-comms-matrix-common.mjs
 * (the child fixture with hold_step and its event log, session readers,
 * evidence) and the Herdr TUI parent of test-live-herdr-comms-matrix.mjs.
 * PI_SUBAGENT_LIVE_EVIDENCE_DIR receives a summary, the sessions and the
 * fixture logs per scenario.
 *
 * Needs Herdr and a model: PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1
 * PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] node scripts/test-live-herdr-question.mjs [live-background] [live-interactive] [off-background]
 * Run it with the PI_SUBAGENT_* variables of an enclosing subagent unset.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { isJsonObject, readJsonString } from "../src/session/session-json.ts";
import {
	agentFrontmatter,
	childToolNames,
	classifyPair,
	createChecks,
	envelopeEntries,
	extensionSource,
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

const SCRIPT_NAME = "test-live-herdr-question";

const STEP_TIMEOUT_MS = 240_000;

/** How long an auto-exit interactive child's tab may stay open after the parent recorded its result. */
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

function shellQuote(value) {
	return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function runHerdr(args) {
	return execFileSync("herdr", args, { encoding: "utf8", timeout: 10_000 });
}

function herdrResult(operation, args) {
	const envelope = JSON.parse(runHerdr(args));

	if (envelope?.error) throw new Error(`herdr ${operation} failed: ${JSON.stringify(envelope.error)}`);

	if (!isJsonObject(envelope?.result)) throw new Error(`herdr ${operation} returned no result`);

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
function childTabIds(needles) {
	return listTabs()
		.filter((tab) => needles.some((needle) => (readJsonString(tab?.label) ?? "").includes(needle)))
		.map((tab) => readJsonString(tab.tab_id))
		.filter(Boolean);
}

function getScreen(paneId) {
	try {
		return runHerdr(["pane", "read", paneId, "--source", "recent", "--lines", "100", "--format", "text"]);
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
  pi.on("session_start", (event) => log({ event: "session_start", reason: event?.reason ?? null }));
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

function buildParentCommand(ctx, run, messaging) {
	const env = [
		rootIsolationBlankAssignments(),
		"PI_SUBAGENT_DISABLE_AMBIENT_AWARENESS=1",
		"PI_SUBAGENT_MUX=herdr",
		"PI_SUBAGENT_HERDR_PLACEMENT=tab",
		`PI_SUBAGENT_DISABLE_MESSAGING=${messaging ? "" : "1"}`,
		`PI_CODING_AGENT_DIR=${shellQuote(ctx.configDir)}`,
		`PI_ARTIFACT_PROJECT_ROOT=${shellQuote(join(ctx.tmpRoot, "artifacts"))}`,
		`PI_SUBAGENT_LIVE_MARKERS=${shellQuote(run.markers)}`,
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

	return `cd ${shellQuote(run.workDir)} && env ${rootIsolationUnsetFlags()} ${env} ${args.join(" ")}`;
}

async function waitFor(what, step, run, timeoutMs = STEP_TIMEOUT_MS) {
	const value = await waitUntil(step, undefined, timeoutMs);

	if (value === undefined) throw new Error(`Timed out waiting for ${what}.\n${getScreen(run.parentPane)}`);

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
	runHerdr(["pane", "send-text", run.parentPane, text]);
	await sleep(500);
	const deadline = Date.now() + 60_000;

	// Sequential on purpose: each round re-sends Enter, then watches one window for the prompt to land.
	/* oxlint-disable no-await-in-loop -- intentional sequential retry */
	while (Date.now() < deadline) {
		runHerdr(["pane", "send-keys", run.parentPane, "Enter"]);
		const settle = Date.now() + 8000;

		while (Date.now() < settle) {
			await sleep(POLL_MS);

			if (getUserText(findParent(run).events).includes(text)) return;
		}
	}
	/* oxlint-enable no-await-in-loop */

	throw new Error(`The parent never took the prompt:\n${getScreen(run.parentPane)}`);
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
			() => (childTabIds([scenario.name, agent]).length === 0 ? true : undefined),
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
		checks.check(
			"the child's tab opened and closed after its report",
			run.childTabs.length > 0 && paneClosed === true,
			`tabs ${run.childTabs.join(",")}; open now: ${childTabIds([scenario.name, agent]).join(",") || "none"}`,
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
			childTabs: run.childTabs,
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

/** Remember the child's tab as soon as it opens, so the close can be checked against it. */
async function watchChildTabs(run, scenario, stop) {
	// Polling is sequential by nature.
	/* oxlint-disable no-await-in-loop -- intentional polling */
	while (!stop.done) {
		for (const id of childTabIds([scenario.name, scenario.agent])) {
			if (!run.childTabs.includes(id)) run.childTabs.push(id);
		}

		await sleep(POLL_MS);
	}
	/* oxlint-enable no-await-in-loop */
}

async function runScenario(ctx, name) {
	const scenario = SCENARIOS[name];

	const run = {
		marker: `LIVE_QUESTION_${name}_${Date.now()}`,
		workDir: join(ctx.tmpRoot, "work", name),
		sessionDir: join(ctx.tmpRoot, "sessions", name),
		markers: join(ctx.tmpRoot, "markers", name),
		logDir: join(ctx.tmpRoot, "logs", name),
		parentFixture: join(ctx.tmpRoot, `parent-fixture-${name}.ts`),
		parentPane: "",
		parentTab: "",
		childTabs: [],
	};

	for (const dir of [run.workDir, run.sessionDir, run.markers, run.logDir]) mkdirSync(dir, { recursive: true });
	writeParentFixture(run.parentFixture, run.logDir);
	const checks = createChecks(name);
	const stop = { done: false };
	const watcher = scenario.agent === PANE_AGENT ? watchChildTabs(run, scenario, stop) : Promise.resolve();
	let result = { parent: undefined, child: undefined, summary: {} };

	console.log(`\n== ${name} (${ctx.model}) ==`);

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
			throw new Error(`Herdr did not create the parent tab: ${JSON.stringify(created)}`);
		runHerdr(["pane", "run", run.parentPane, buildParentCommand(ctx, run, scenario.messaging)]);
		await waitFor(
			"the parent Pi to start",
			() => (/escape interrupt|ctrl\+o|Model scope:/.test(getScreen(run.parentPane)) ? true : undefined),
			run,
			30_000,
		);
		const runner = scenario.messaging ? scenarioLive : scenarioOff;

		result = await runner(ctx, run, checks, scenario);
	} catch (error) {
		checks.check("scenario ran to the end", false, error instanceof Error ? error.message : String(error));
	} finally {
		stop.done = true;
		await watcher;
		releaseAll(run.markers);

		for (const id of childTabIds([scenario.name, scenario.agent])) closeQuiet("tab", id);
		closeQuiet("tab", run.parentTab);
		closeQuiet("pane", run.parentPane);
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
			`SKIP ${SCRIPT_NAME}: set PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking]. No Herdr surfaces were created.`,
		);

		return;
	}

	const names = process.argv.slice(2);
	const known = Object.keys(SCENARIOS);

	for (const name of names) {
		if (!known.includes(name))
			throw new Error(`Unknown scenario ${JSON.stringify(name)}; choose from ${known.join(", ")}.`);
	}

	const status = JSON.parse(runHerdr(["status", "server", "--json"]));

	if (status.running !== true || status.compatible !== true)
		throw new Error(`Herdr server is not ready: ${JSON.stringify(status)}`);
	const releaseLock = acquireLiveWindowLock(SCRIPT_NAME);
	const ctx = setup("herdr-question");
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
		console.log(`${row.scenario} | ${row.outcome}${row.failed.length ? ` | ${row.failed.join("; ")}` : ""}`);

	if (rows.some((row) => row.outcome !== "pass")) process.exitCode = 1;
}

await main();
