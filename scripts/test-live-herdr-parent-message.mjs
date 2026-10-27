#!/usr/bin/env node
/**
 * Live TUI scenarios for ticket 03 (ADR 0006): a TUI parent messages its
 * running children with `subagent_message`.
 *
 * - background-note: the parent launches an async background child that parks
 *   in a fixture tool (`slow_step`). While the tool runs, the parent calls
 *   `subagent_message` with a note. The parent's receipt must be accepted and
 *   name the child's open tool; the child's session must record the envelope
 *   (matched on `details.letterId`) and its final report must follow the note;
 *   the parent must surface that report.
 * - interactive-wake: the parent launches an async interactive child that
 *   replies and then waits idle. A `note` must not wake it: no run starts in
 *   the quiet window after the note. A `request` must wake it: a run starts,
 *   and the child's answer uses both the request and the earlier note.
 *
 * The harness submits each parent step as its own prompt after the TUI has
 * started and the parent is idle, so the parent model only calls one tool per
 * step. Fixture extensions log run events (`agent_start`, `agent_settled`) for
 * the parent and the child; every verdict is read from the parent and the
 * child session JSONL plus those logs.
 *
 * Needs Herdr and a model: PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1
 * PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking]. Optional arguments select
 * scenarios (default: both). PI_SUBAGENT_LIVE_EVIDENCE_DIR, when set, receives
 * the parent and child session JSONL, the event logs and a summary per scenario.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isJsonObject, readJsonString } from "../src/session/session-json.ts";
import {
	getAssistantTexts,
	getToolResults,
	getUserText,
	listJsonlFiles,
	parseJsonl,
	rootIsolationBlankAssignments,
	rootIsolationUnsetFlags,
	setup,
	writeAgent,
} from "./live-test-common.mjs";
import { splitLiveTestModel } from "./live-test-config.mjs";
import { acquireLiveWindowLock } from "./live-test-guard.mjs";
import { pollUntil, sleep } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-parent-message";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const LIVE_MODEL_ENV = "PI_SUBAGENT_LIVE_MODEL";

const SCENARIOS = ["background-note", "interactive-wake"];

const POLL_MS = 500;

const RUN_TIMEOUT_MS = 240_000;

/** How long `slow_step` keeps the background child inside a tool call: the parent's message must land while it runs. */
const SLOW_STEP_MS = 90_000;

/** How long the idle child must stay quiet after a note: a run the note started would show by then. */
const NOTE_QUIET_WINDOW_MS = 20_000;

/** Let the child's open tool age past zero seconds before the parent sends, so the receipt names a tool with an age. */
const TOOL_AGE_BEFORE_SEND_MS = 2000;

const repoRoot = resolve(import.meta.dirname, "..");

const extensionSource = join(repoRoot, "src", "index.ts");

function shellQuote(value) {
	return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function runHerdr(args) {
	return execFileSync("herdr", args, { cwd: repoRoot, encoding: "utf8", timeout: 10_000 });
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

/** Close the child surfaces: interactive children open their own Herdr tab, labelled with their title or agent. */
function closeTabsLabelled(needles) {
	const result = herdrResult("tab list", ["tab", "list"]);

	for (const tab of Array.isArray(result.tabs) ? result.tabs : []) {
		const label = readJsonString(tab?.label) ?? "";

		if (needles.some((needle) => label.includes(needle))) closeQuiet("tab", readJsonString(tab.tab_id));
	}
}

function requireHerdr() {
	const status = JSON.parse(runHerdr(["status", "server", "--json"]));

	if (status.running !== true || status.compatible !== true) {
		throw new Error(`Herdr server is not ready: ${JSON.stringify(status)}`);
	}
}

function getScreen(paneId) {
	try {
		return runHerdr(["pane", "read", paneId, "--source", "recent", "--lines", "100", "--format", "text"]);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/**
 * One fixture for the parent and the child: it logs run events to
 * `$PI_SUBAGENT_LIVE_LOG_DIR/<role>-events.jsonl` (the child inherits the
 * parent's env, so the role comes from `PI_SUBAGENT_NAME`) and gives the child
 * `slow_step`, a tool that runs for `PI_SUBAGENT_LIVE_SLOW_STEP_MS`.
 */
function writeFixture(ctx) {
	const path = join(ctx.tmpRoot, "parent-message-fixture.ts");

	writeFileSync(
		path,
		`import { appendFileSync } from "node:fs";
import { join } from "node:path";
const role = process.env.PI_SUBAGENT_NAME ? "child" : "parent";
const logFile = join(process.env.PI_SUBAGENT_LIVE_LOG_DIR, role + "-events.jsonl");
const log = (entry) => appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + "\\n");
export default function (pi) {
  pi.on("agent_start", () => log({ event: "agent_start" }));
  pi.on("agent_settled", (event) => log({ event: "agent_settled", aborted: event.aborted }));
  if (role !== "child") return;
  pi.registerTool({
    name: "slow_step",
    label: "Slow step",
    description: "Runs the slow step of the task and reports when it is done.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_id, _params, signal) {
      log({ event: "slow_step_started" });
      await new Promise((done) => {
        const timer = setTimeout(done, Number(process.env.PI_SUBAGENT_LIVE_SLOW_STEP_MS));
        signal?.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
      });
      return { content: [{ type: "text", text: "Slow step done." }], details: {} };
    },
  });
}
`,
		"utf8",
	);

	return path;
}

function readEvents(logDir, role) {
	const file = join(logDir, `${role}-events.jsonl`);

	return existsSync(file) ? parseJsonl(file) : [];
}

function isIdle(events) {
	return events.at(-1)?.event === "agent_settled";
}

function buildParentCommand(ctx, fixturePath, logDir) {
	const env = [
		rootIsolationBlankAssignments(),
		"PI_SUBAGENT_DISABLE_AMBIENT_AWARENESS=1",
		"PI_SUBAGENT_MUX=herdr",
		"PI_SUBAGENT_HERDR_PLACEMENT=tab",
		"PI_SUBAGENT_DISABLE_MESSAGING=",
		`PI_CODING_AGENT_DIR=${shellQuote(ctx.configDir)}`,
		`PI_ARTIFACT_PROJECT_ROOT=${shellQuote(join(ctx.tmpRoot, "artifacts"))}`,
		`PI_SUBAGENT_LIVE_LOG_DIR=${shellQuote(logDir)}`,
		`PI_SUBAGENT_LIVE_SLOW_STEP_MS=${SLOW_STEP_MS}`,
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
		shellQuote(fixturePath),
		"--session-dir",
		shellQuote(ctx.sessionDir),
		"--no-context-files",
	].join(" ");

	return `cd ${shellQuote(ctx.workDir)} && env ${rootIsolationUnsetFlags()} ${env} ${args}`;
}

function writeChildAgent(ctx, scenario, fixturePath) {
	// writeAgent drops undefined keys, so a ref without a thinking level writes no thinking line.
	const { model, thinking } = splitLiveTestModel(ctx.model);
	const background = scenario.name === "background-note";

	writeAgent(
		ctx.agentsDir,
		scenario.agentName,
		{
			name: scenario.agentName,
			description: `Live parent-message probe (${scenario.name}).`,
			mode: background ? "background" : "interactive",
			async: "true",
			"auto-exit": background ? "true" : "false",
			"parent-close-policy": "terminate",
			spawning: "false",
			model,
			thinking,
			extensions: fixturePath,
			// Background children report by ending their turn; caller_ping would end them early.
			"deny-tools": background ? "caller_ping" : undefined,
			"no-context-files": "true",
		},
		background
			? "Call the slow_step tool exactly once. When it returns, write a one-line final report that says the slow step is done."
			: `Reply with exactly ${scenario.readyText} and end your turn. Then wait: your parent will send you messages. Call subagent_done only when a message from your parent tells you to finish.`,
	);
}

function findSession(sessionDir, predicate) {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);

		if (predicate(events)) return { file, events };
	}

	return undefined;
}

function findParent(ctx, marker) {
	return findSession(ctx.sessionDir, (events) => getUserText(events).includes(marker));
}

function findChild(ctx, childName) {
	return findSession(ctx.sessionDir, (events) =>
		events.some(
			(event) =>
				event.type === "custom" &&
				event.customType === "pi-subagents_launch_metadata" &&
				event.data?.name === childName,
		),
	);
}

/** The child's transcript entry for one letter, matched on `details.letterId`. */
function envelopeIndex(events, letterId) {
	return events.findIndex(
		(event) =>
			event.type === "custom_message" &&
			event.customType === "subagent_message" &&
			event.details?.letterId === letterId,
	);
}

/** The parent's `subagent_message` results, oldest first. */
function messageResults(events) {
	return getToolResults(events, "subagent_message");
}

function resultText(result) {
	return (result?.content ?? [])
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/** The parent's transcript entries that carry the child's report. */
function reportEntries(events, childName) {
	return events.filter(
		(event) =>
			event.type === "custom_message" &&
			event.customType === "subagent_result" &&
			JSON.stringify(event.content).includes(childName),
	);
}

function assistantTextsAfter(events, index) {
	return getAssistantTexts(index < 0 ? [] : events.slice(index + 1));
}

async function submit(parentPane, isSubmitted) {
	const deadline = Date.now() + 60_000;

	// Sequential on purpose: each round re-sends Enter, then watches one window for the prompt to land.
	/* oxlint-disable no-await-in-loop -- intentional sequential retry */
	while (Date.now() < deadline) {
		runHerdr(["pane", "send-keys", parentPane, "Enter"]);
		const settle = Date.now() + 8000;

		while (Date.now() < settle) {
			await sleep(POLL_MS);

			if (isSubmitted()) return;
		}
	}
	/* oxlint-enable no-await-in-loop */

	throw new Error(`The parent never took the prompt:\n${getScreen(parentPane)}`);
}

async function waitFor(what, step, timeoutMs = RUN_TIMEOUT_MS) {
	const value = await pollUntil(step, { timeoutMs, intervalMs: POLL_MS });

	if (value === undefined) throw new Error(`Timed out waiting for ${what}.`);

	return value;
}

async function waitForStartup(parentPane) {
	await waitFor(
		`the parent Pi to start:\n${getScreen(parentPane)}`,
		() => (/escape interrupt|ctrl\+o|Model scope:/.test(getScreen(parentPane)) ? true : undefined),
		30_000,
	);
}

/** Submit one parent step once the parent is idle; resolves when its session records the prompt. */
async function prompt(ctx, run, text) {
	await waitFor("the parent to be idle before the next step", () =>
		isIdle(readEvents(run.logDir, "parent")) || readEvents(run.logDir, "parent").length === 0 ? true : undefined,
	);
	runHerdr(["pane", "send-text", run.parentPane, text]);
	await sleep(500);
	await submit(run.parentPane, () => getUserText(findParent(ctx, run.marker)?.events ?? []).includes(text));
}

/** Ask the parent to send one message and return its tool result once recorded. */
async function sendThroughParent(ctx, run, kind, body) {
	const before = messageResults(findParent(ctx, run.marker)?.events ?? []).length;

	await prompt(
		ctx,
		run,
		`Call subagent_message once with to "${run.scenario.childName}", kind "${kind}", and message "${body}". Do nothing else, and end your turn after the tool returns.`,
	);

	return waitFor(`the parent's subagent_message ${kind} result`, () => {
		const results = messageResults(findParent(ctx, run.marker)?.events ?? []);

		return results.length > before ? results.at(-1) : undefined;
	});
}

function saveEvidence(ctx, run, parent, child, summary) {
	const dir = process.env.PI_SUBAGENT_LIVE_EVIDENCE_DIR;

	if (!dir) return;
	const target = join(dir, run.scenario.name);

	mkdirSync(target, { recursive: true });

	if (parent) copyFileSync(parent.file, join(target, "parent-session.jsonl"));

	if (child) copyFileSync(child.file, join(target, "child-session.jsonl"));

	for (const role of ["parent", "child"]) {
		const log = join(run.logDir, `${role}-events.jsonl`);

		if (existsSync(log)) copyFileSync(log, join(target, `${role}-events.jsonl`));
	}

	writeFileSync(join(target, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
}

function expect(checks, name, ok, detail = "") {
	checks.push({ name, ok: Boolean(ok), detail });
	console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}

/** Box 1: a note to a background child that is running a tool. */
async function backgroundNote(ctx, run, checks) {
	const code = `HERON-${process.pid}`;

	await prompt(
		ctx,
		run,
		`${run.marker}: call subagent once with name "${run.scenario.childName}", agent "${run.scenario.agentName}", title "${run.scenario.title}", and task "Follow your built-in instructions.". Then end your turn.`,
	);

	await waitFor("the child to open slow_step", () =>
		readEvents(run.logDir, "child").find((event) => event.event === "slow_step_started"),
	);

	await sleep(TOOL_AGE_BEFORE_SEND_MS);

	const receipt = await sendThroughParent(
		ctx,
		run,
		"note",
		`Change of plan: end your final report with the code word ${code}.`,
	);

	expect(checks, "parent receipt is accepted", receipt.details?.verdict === "accepted", resultText(receipt));
	// ADR 0006, "Receipts": the state names the receiver's open tool and its age.
	expect(
		checks,
		"parent receipt names the open tool and its age",
		/\(running slow_step for \d+s\)/.test(resultText(receipt)),
	);

	const parent = await waitFor("the parent to record the child's report", () => {
		const found = findParent(ctx, run.marker);

		return found && reportEntries(found.events, run.scenario.childName).length > 0 ? found : undefined;
	});

	const child = findChild(ctx, run.scenario.childName);
	const at = envelopeIndex(child?.events ?? [], receipt.details?.messageId);
	const envelope = child?.events[at];
	const childFinal = assistantTextsAfter(child?.events ?? [], at);
	const report = JSON.stringify(reportEntries(parent.events, run.scenario.childName).map((entry) => entry.content));

	const parentWroteCodeFirst =
		getAssistantTexts(parent.events).some((text) => text.includes(code)) && !report.includes(code);

	expect(checks, "child session records the envelope with the letter id", at >= 0, receipt.details?.messageId);
	expect(checks, "envelope relation is parent", envelope?.details?.relation === "parent");
	expect(
		checks,
		"child final report follows the note",
		childFinal.some((text) => text.includes(code)),
		code,
	);
	expect(checks, "parent surfaces the child's report with the code word", report.includes(code));

	return {
		parent,
		child,
		summary: {
			receipt: resultText(receipt),
			letterId: receipt.details?.messageId,
			envelope,
			childFinal,
			// scripts/AGENTS.md: duplicate (parent did the child's work), clean_yield (child did it and the parent surfaced it).
			outcome: parentWroteCodeFirst ? "duplicate" : report.includes(code) ? "clean_yield" : "auxiliary",
		},
	};
}

/** Box 2: an idle interactive child is not woken by a note and is woken by a request. */
async function interactiveWake(ctx, run, checks) {
	const noteCode = `OSPREY-${process.pid}`;
	const requestCode = `PLOVER-${process.pid}`;

	await prompt(
		ctx,
		run,
		`${run.marker}: call subagent once with name "${run.scenario.childName}", agent "${run.scenario.agentName}", title "${run.scenario.title}", and task "Follow your built-in instructions.". Then end your turn.`,
	);
	await waitFor("the interactive child to reply and go idle", () => {
		const child = findChild(ctx, run.scenario.childName);
		const ready = child && getAssistantTexts(child.events).some((text) => text.includes(run.scenario.readyText));

		return ready && isIdle(readEvents(run.logDir, "child")) ? true : undefined;
	});
	// From here until the request, any run the child starts was started by the note.
	const idleSince = Date.now();
	const note = await sendThroughParent(ctx, run, "note", `Remember the code word ${noteCode}; you will need it later.`);

	expect(
		checks,
		"note receipt is accepted and says the child is idle",
		note.details?.verdict === "accepted" && /\(idle/.test(resultText(note)),
		resultText(note),
	);
	await sleep(NOTE_QUIET_WINDOW_MS);
	const quiet = findChild(ctx, run.scenario.childName);
	const noteAt = envelopeIndex(quiet?.events ?? [], note.details?.messageId);

	const startsAfterNote = readEvents(run.logDir, "child").filter(
		(event) => event.event === "agent_start" && event.at > idleSince,
	);

	expect(checks, "child session records the note envelope", noteAt >= 0, note.details?.messageId);
	expect(
		checks,
		"the note starts no run in the quiet window",
		startsAfterNote.length === 0,
		`${startsAfterNote.length} agent_start events`,
	);
	expect(
		checks,
		"no assistant message follows the note",
		assistantTextsAfter(quiet?.events ?? [], noteAt).length === 0,
	);
	const requestSentAt = Date.now();

	const request = await sendThroughParent(
		ctx,
		run,
		"request",
		`Reply with ${requestCode} and the code word from my earlier note, then end your turn.`,
	);

	expect(
		checks,
		"request receipt is accepted and says it starts a turn",
		request.details?.verdict === "accepted" && /starts a turn/.test(resultText(request)),
		resultText(request),
	);

	// A manual-lifecycle interactive child has no subagent_done tool (src/tools/denied-tools.ts), so the parent gets no
	// report until the operator closes the pane: the proof of the wake is the child's own answer after the request.
	const child = await waitFor("the woken child to answer the request", () => {
		const found = findChild(ctx, run.scenario.childName);
		const at = envelopeIndex(found?.events ?? [], request.details?.messageId);

		return at >= 0 && assistantTextsAfter(found.events, at).some((text) => text.includes(requestCode))
			? found
			: undefined;
	});

	const parent = findParent(ctx, run.marker);
	const requestAt = envelopeIndex(child.events, request.details?.messageId);
	const answer = assistantTextsAfter(child.events, requestAt);

	const startsAfterRequest = readEvents(run.logDir, "child").filter(
		(event) => event.event === "agent_start" && event.at >= requestSentAt,
	);

	expect(checks, "child session records the request envelope", requestAt > noteAt, request.details?.messageId);
	expect(checks, "the request starts a run", startsAfterRequest.length > 0);
	expect(
		checks,
		"the child answers the request",
		answer.some((text) => text.includes(requestCode)),
		requestCode,
	);
	expect(
		checks,
		"the child read the earlier note at its next turn",
		answer.some((text) => text.includes(noteCode)),
		noteCode,
	);

	return {
		parent,
		child,
		summary: {
			noteReceipt: resultText(note),
			requestReceipt: resultText(request),
			noteLetterId: note.details?.messageId,
			requestLetterId: request.details?.messageId,
			childAnswer: answer,
			childEvents: readEvents(run.logDir, "child"),
		},
	};
}

const RUNNERS = { "background-note": backgroundNote, "interactive-wake": interactiveWake };

async function runScenario(ctx, fixturePath, name) {
	const token = `${Date.now()}-${process.pid}`;

	const scenario = {
		name,
		agentName: `live-message-${name}-${process.pid}`,
		// The subagent tool caps a child name at 32 characters: "msg-note-<pid>" and "msg-wake-<pid>" stay well under it.
		childName: `msg-${name.split("-").at(-1)}-${process.pid}`,
		readyText: `CHILD_READY_${token}`,
		title: `Parent message probe ${process.pid}`,
	};

	const run = {
		scenario,
		marker: `LIVE_PARENT_MESSAGE_${name}_${token}`,
		logDir: join(ctx.tmpRoot, `logs-${name}`),
		parentPane: "",
		parentTab: "",
	};

	const checks = [];

	mkdirSync(run.logDir, { recursive: true });
	writeChildAgent(ctx, scenario, fixturePath);
	console.log(`\n== scenario ${name} (${ctx.model}) ==`);

	try {
		const created = herdrResult("tab create", [
			"tab",
			"create",
			"--cwd",
			ctx.workDir,
			"--label",
			run.marker,
			"--no-focus",
		]);

		run.parentPane = created.root_pane?.pane_id ?? created.pane?.pane_id ?? "";
		run.parentTab = created.tab?.tab_id ?? "";

		if (!run.parentPane || !run.parentTab)
			throw new Error(`Herdr did not create the parent tab: ${JSON.stringify(created)}`);
		runHerdr(["pane", "run", run.parentPane, buildParentCommand(ctx, fixturePath, run.logDir)]);
		await waitForStartup(run.parentPane);
		const { parent, child, summary } = await RUNNERS[name](ctx, run, checks);

		saveEvidence(ctx, run, parent, child, { model: ctx.model, scenario: name, checks, ...summary });
		console.log(`  parent session ${parent?.file}; child session ${child?.file}`);
	} catch (error) {
		checks.push({
			name: "scenario ran to the end",
			ok: false,
			detail: error instanceof Error ? error.message : String(error),
		});
		console.log(`  FAIL scenario ran to the end (${error instanceof Error ? error.message : String(error)})`);
		saveEvidence(ctx, run, findParent(ctx, run.marker), findChild(ctx, scenario.childName), {
			model: ctx.model,
			scenario: name,
			checks,
		});
	} finally {
		closeTabsLabelled([scenario.agentName, scenario.childName, scenario.title]);
		closeQuiet("tab", run.parentTab);
		closeQuiet("pane", run.parentPane);
	}

	for (const check of checks) check.scenario = name;

	return checks;
}

async function main() {
	if (process.env[OPT_IN_ENV] !== "1" || !process.env[LIVE_MODEL_ENV]) {
		console.log(
			`SKIP ${SCRIPT_NAME}: set ${OPT_IN_ENV}=1 and ${LIVE_MODEL_ENV}=provider/model[:thinking]. No Herdr surfaces were created.`,
		);

		return;
	}

	const names = process.argv.slice(2);

	for (const name of names) {
		if (!SCENARIOS.includes(name))
			throw new Error(`Unknown scenario ${JSON.stringify(name)}; choose from ${SCENARIOS.join(", ")}.`);
	}

	requireHerdr();
	const releaseLock = acquireLiveWindowLock(SCRIPT_NAME);
	const ctx = setup("herdr-parent-message");
	const results = [];

	ctx.workDir = join(ctx.tmpRoot, "work");
	mkdirSync(ctx.workDir, { recursive: true });

	try {
		const fixturePath = writeFixture(ctx);

		for (const name of names.length > 0 ? names : SCENARIOS) {
			// Scenarios share one Herdr server and one config root; they run one after another.
			// oxlint-disable-next-line no-await-in-loop
			results.push(...(await runScenario(ctx, fixturePath, name)));
		}
	} finally {
		releaseLock();
		ctx.cleanup();
	}

	const failed = results.filter((result) => !result.ok);

	console.log(`\n${results.length - failed.length}/${results.length} checks passed`);

	if (failed.length > 0) {
		for (const result of failed) console.log(`FAIL [${result.scenario}] ${result.name}`);
		process.exitCode = 1;
	}
}

await main();
