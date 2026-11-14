#!/usr/bin/env node
/**
 * Live test of ticket 03 (ADR 0006): a parent messages its running `pi -p`
 * child, and the child still exits.
 *
 * A `pi -p` parent sits in a synchronous wait while its child runs, so its
 * model cannot call `subagent_message` then. This script plays the parent: it
 * launches the child the way a background launch does (the env comes from
 * `getBaseSubagentEnvVars`, the extension is `src/tools/subagent-done.ts`) and
 * writes letters with `sendLetter` from `src/runtime/message-sender.ts`, the
 * module the tool uses. A fixture extension gives the child a slow tool and
 * marks its session shutdown. Scenarios (default: all of them):
 *
 * - on: a note arrives while the child runs a tool. The receipt is accepted and
 *   names the open tool; the session records the envelope (matched on
 *   `details.letterId`) between the tool result and the final answer; the
 *   final answer follows the note; the child exits soon after its shutdown.
 * - cutoff: a note arrives when the run is about to settle. The closing cutoff
 *   drains it and the run takes one more turn; a second note sent during that
 *   last turn stays queued. The child still exits.
 * - off: `PI_SUBAGENT_DISABLE_MESSAGING=1`. The letter stays unclaimed, the
 *   session records no envelope, the child still exits.
 *
 * Usage: PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] node scripts/test-e2e-live-parent-message.mjs [on] [cutoff] [off]
 * Run it with the PI_SUBAGENT_* variables of an enclosing subagent unset.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { getBaseSubagentEnvVars } from "../src/launch/prep.ts";
import { getSkillVisibilitySpec } from "../src/launch/skill-visibility.ts";
import { sendLetter } from "../src/runtime/message-sender.ts";
import { inboxPathForSession, listPendingLetters, parentInboxEnvValue } from "../src/session/inbox.ts";
import { readJsonString } from "../src/session/session-json.ts";
import { buildRootPiEnv, parseJsonl, setup } from "./live-test-common.mjs";
import { LIVE_PI_RUN_TIMEOUT_MS } from "./live-test-config.mjs";

/** The `pi` this script runs: PI_E2E_PI_BIN, else the `pi` on PATH. */
const piBin = process.env.PI_E2E_PI_BIN ?? "pi";

const repoRoot = resolve(import.meta.dirname, "..");

const subagentDonePath = join(repoRoot, "src", "tools", "subagent-done.ts");

const inboxModulePath = join(repoRoot, "src", "session", "inbox.ts");

const SCENARIOS = ["on", "cutoff", "off"];

/** How long the child may live after its `session_shutdown`; a live handle would keep a `pi -p` child running for good. */
const EXIT_AFTER_SHUTDOWN_LIMIT_MS = 10_000;

/** How long the slow tool runs in the "on" and "off" scenarios: long enough to send a letter while it is open. */
const SLOW_STEP_MS = 15_000;

/** The slow tool in the cutoff scenario: the letter arrives at settle, not during the tool. */
const SHORT_STEP_MS = 500;

/** How long to wait for a fixture marker before the scenario fails. */
const MARKER_WAIT_MS = 5 * 60_000;

const MARKER_POLL_MS = 100;

const SUBAGENT_MESSAGE_CUSTOM_TYPE = "subagent_message";

/** Every child this script started, so a failed scenario cannot leave one running. */
const startedRuns = [];

/**
 * The fixture extension. `slow_step` keeps the child inside a tool call for a
 * fixed time. The settle hold blocks the event loop on purpose until a letter
 * waits in the inbox: the receiver's folder watcher must not claim the letter
 * before the receiver's own `agent_before_settle` handler drains the inbox,
 * so this fixture is loaded before `subagent-done.ts` and its handler runs first.
 */
const FIXTURE_SOURCE = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { listPendingLetters } from ${JSON.stringify(inboxModulePath)};

const markers = process.env.PI_SUBAGENT_LIVE_MARKERS;
const slowStepMs = Number(process.env.PI_SUBAGENT_LIVE_SLOW_STEP_MS);
const holdSettle = process.env.PI_SUBAGENT_LIVE_HOLD_SETTLE === "1";
const inbox = process.env.PI_SUBAGENT_LIVE_INBOX;
const HOLD_LIMIT_MS = 120000;

function mark(name) {
	writeFileSync(join(markers, name), String(Date.now()));
}

export default function (pi) {
	pi.registerTool({
		name: "slow_step",
		label: "Slow step",
		description: "Runs the slow step of the task and reports when it is done.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		async execute(_toolCallId, _params, signal) {
			mark("slow-step-started");
			await new Promise((resolve) => {
				const timer = setTimeout(resolve, slowStepMs);
				signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
			});
			return { content: [{ type: "text", text: "Slow step done." }], details: {} };
		},
	});

	let held = false;
	pi.on("agent_before_settle", () => {
		if (!holdSettle || held) return undefined;
		held = true;
		mark("settle-hold");
		const sleeper = new Int32Array(new SharedArrayBuffer(4));
		const deadline = Date.now() + HOLD_LIMIT_MS;
		while (listPendingLetters(inbox).length === 0 && Date.now() < deadline) Atomics.wait(sleeper, 0, 0, 50);
		return undefined;
	});

	pi.on("session_shutdown", () => mark("session-shutdown"));
}
`;

const CHILD_TASK = [
	"Complete your task autonomously.",
	"",
	"Call the slow_step tool exactly once. When it returns, write a one-line final report that says the slow step is done.",
	"",
	"Your FINAL assistant message should summarize what you accomplished.",
].join("\n");

function sleep(ms) {
	return new Promise((done) => setTimeout(done, ms));
}

function token(prefix) {
	return `${prefix}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

/** One scenario's checks; a failed check fails the script, and every check is printed as evidence. */
function createChecks(scenario) {
	const results = [];

	return {
		results,
		check(name, ok, detail = "") {
			results.push({ scenario, name, ok: Boolean(ok), detail });
			console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
		},
	};
}

/** The env a background launch gives a child with no agent file, plus this script's fixture variables. */
function childEnv(ctx, files, scenario) {
	const launchEnv = getBaseSubagentEnvVars(
		{
			agentDefs: null,
			denySet: new Set(),
			runtimePaths: { localAgentConfigDir: null },
			sessionFile: files.parentSession,
			skillLaunchPlan: { visibilitySpec: getSkillVisibilitySpec(undefined) },
		},
		{ agent: "message-probe", name: "probe", title: "Parent message probe", task: CHILD_TASK },
		() => "standalone",
	);

	return buildRootPiEnv(ctx.configDir, process.env, {
		...launchEnv,
		PI_SUBAGENT_AUTO_EXIT: "1",
		PI_SUBAGENT_SESSION: files.childSession,
		PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
		PI_SUBAGENT_DISABLE_MESSAGING: scenario === "off" ? "1" : "",
		PI_SUBAGENT_LIVE_MARKERS: files.markers,
		PI_SUBAGENT_LIVE_SLOW_STEP_MS: String(scenario === "cutoff" ? SHORT_STEP_MS : SLOW_STEP_MS),
		PI_SUBAGENT_LIVE_HOLD_SETTLE: scenario === "cutoff" ? "1" : "",
		PI_SUBAGENT_LIVE_INBOX: inboxPathForSession(files.childSession),
	});
}

function startChild(ctx, files, scenario) {
	const args = [
		"-p",
		"--session",
		files.childSession,
		"--no-extensions",
		// The fixture loads first so its settle hold runs before the receiver's handler.
		"-e",
		files.fixture,
		"-e",
		subagentDonePath,
		"--model",
		ctx.model,
		CHILD_TASK,
	];

	const child = spawn(piBin, args, {
		cwd: files.workDir,
		env: childEnv(ctx, files, scenario),
		stdio: ["ignore", "pipe", "pipe"],
	});

	const run = { child, stdout: "", stderr: "", exit: undefined };

	startedRuns.push(run);

	child.stdout.on("data", (chunk) => (run.stdout += chunk));
	child.stderr.on("data", (chunk) => (run.stderr += chunk));
	run.exited = new Promise((done) => {
		child.once("exit", (code, signal) => {
			run.exit = { code, signal, at: Date.now() };
			done(run.exit);
		});
	});

	return run;
}

function readMarker(files, name) {
	const path = join(files.markers, name);

	return existsSync(path) ? Number(readFileSync(path, "utf8")) : undefined;
}

/** Wait for a fixture marker; undefined when the child exits first or the wait runs out. */
async function waitForMarker(run, files, name) {
	const deadline = Date.now() + MARKER_WAIT_MS;

	while (Date.now() < deadline) {
		const at = readMarker(files, name);

		if (at !== undefined) return at;

		if (run.exit) return undefined;
		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await sleep(MARKER_POLL_MS);
	}

	return undefined;
}

/** Wait for the child to exit: killed after the run limit, or once it outlives its shutdown by the exit limit. */
async function waitForExit(run, files) {
	const runDeadline = Date.now() + LIVE_PI_RUN_TIMEOUT_MS;

	while (!run.exit) {
		const shutdownAt = readMarker(files, "session-shutdown");
		const overShutdown = shutdownAt !== undefined && Date.now() - shutdownAt > EXIT_AFTER_SHUTDOWN_LIMIT_MS;

		if (overShutdown || Date.now() > runDeadline) {
			run.killedBy = overShutdown ? "exit limit after session_shutdown" : "run limit";
			run.child.kill("SIGKILL");
			break;
		}

		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await sleep(MARKER_POLL_MS);
	}

	return run.exited;
}

function sender(files) {
	return { inbox: parentInboxEnvValue(files.parentSession), name: "root", agent: "", cwd: files.workDir };
}

function recipient(files) {
	return { label: "probe", inbox: inboxPathForSession(files.childSession) };
}

function note(body) {
	return { kind: "note", body, replyTo: undefined };
}

/** A compact line per session entry, so the evidence shows where each message landed. */
function timeline(entries) {
	return entries.map((entry, index) => {
		if (entry.type === "message") {
			const message = entry.message ?? {};

			// A user message may hold its text as a plain string.
			const parts = Array.isArray(message.content)
				? message.content
				: [{ type: "text", text: readJsonString(message.content) ?? "" }];

			const tools = parts.filter((part) => part.type === "toolCall").map((part) => part.name);

			const text = parts
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join(" ")
				.slice(0, 160);

			return `#${index} message ${message.role}${message.toolName ? ` ${message.toolName}` : ""}${tools.length ? ` calls ${tools.join(",")}` : ""}${text ? `: ${JSON.stringify(text)}` : ""}`;
		}

		if (entry.type === "custom_message")
			return `#${index} custom_message ${entry.customType} details=${JSON.stringify(entry.details)}`;

		return `#${index} ${entry.type}`;
	});
}

function envelopeEntries(entries) {
	return entries.filter(
		(entry) => entry.type === "custom_message" && entry.customType === SUBAGENT_MESSAGE_CUSTOM_TYPE,
	);
}

/** The index of the envelope whose `details.letterId` is this letter id, or -1. */
function envelopeIndex(entries, letterId) {
	return entries.findIndex(
		(entry) =>
			entry.type === "custom_message" &&
			entry.customType === SUBAGENT_MESSAGE_CUSTOM_TYPE &&
			entry.details?.letterId === letterId,
	);
}

function isFinalAnswer(entry) {
	return (
		entry.type === "message" &&
		entry.message?.role === "assistant" &&
		entry.message.stopReason === "stop" &&
		!(entry.message.content ?? []).some((part) => part.type === "toolCall")
	);
}

function claimedLetters(files) {
	const folder = join(inboxPathForSession(files.childSession), "claimed");

	return existsSync(folder) ? readdirSync(folder) : [];
}

function pendingLetterIds(files) {
	// A letter file name ends with the letter id (src/session/inbox.ts).
	return listPendingLetters(inboxPathForSession(files.childSession)).map(
		(name) => /(m-[0-9a-f]{8})\.json$/.exec(name)?.[1] ?? name,
	);
}

function checkExit(checks, run, files) {
	const shutdownAt = readMarker(files, "session-shutdown");

	checks.check("child ran its session_shutdown", shutdownAt !== undefined);
	checks.check(
		`child exited within ${EXIT_AFTER_SHUTDOWN_LIMIT_MS} ms of session_shutdown`,
		!run.killedBy && run.exit && shutdownAt !== undefined && run.exit.at - shutdownAt <= EXIT_AFTER_SHUTDOWN_LIMIT_MS,
		run.killedBy
			? `killed: ${run.killedBy}`
			: `exit ${run.exit?.code} ${run.exit?.signal ?? ""} ${shutdownAt === undefined ? "" : `${run.exit.at - shutdownAt} ms after shutdown`}`,
	);
	checks.check("child exit code is 0", run.exit?.code === 0, `code ${run.exit?.code}`);
}

function printEvidence(run, files, entries, receipts) {
	console.log("  receipts:");

	for (const receipt of receipts) console.log(`    ${JSON.stringify(receipt)}`);
	console.log("  child stdout:");
	console.log(run.stdout.trim().replace(/^/gm, "    "));

	if (run.stderr.trim()) {
		console.log("  child stderr (tail):");
		console.log(run.stderr.trim().slice(-2000).replace(/^/gm, "    "));
	}

	console.log(`  child session ${files.childSession} timeline:`);

	for (const line of timeline(entries)) console.log(`    ${line}`);
	console.log("  envelope entries (JSONL):");

	for (const entry of envelopeEntries(entries)) console.log(`    ${JSON.stringify(entry)}`);
	console.log(
		`  inbox after exit: pending ${JSON.stringify(pendingLetterIds(files))}, claimed ${JSON.stringify(claimedLetters(files))}`,
	);
}

async function scenarioOn(ctx, files, checks) {
	const code = token("HERON");
	const run = startChild(ctx, files, "on");
	const toolStartedAt = await waitForMarker(run, files, "slow-step-started");

	checks.check("child opened slow_step", toolStartedAt !== undefined);
	// Let the tool age past zero seconds, so the receipt names a running tool, not a fresh one.
	await sleep(2000);

	const receipt = await sendLetter(
		recipient(files),
		sender(files),
		note(`Change of plan: end your final report with the code word ${code}.`),
	);

	checks.check("receipt is accepted", receipt.verdict === "accepted", receipt.text);
	// ADR 0006, "Receipts": the state names the receiver's open tool and its age.
	checks.check("receipt names the open tool and its age", /\(running slow_step for \d+s\)/.test(receipt.text));
	await waitForExit(run, files);
	const entries = parseJsonl(files.childSession);
	const at = envelopeIndex(entries, receipt.messageId);
	const envelope = entries[at];

	const toolResultAt = entries.findIndex(
		(entry) => entry.message?.role === "toolResult" && entry.message.toolName === "slow_step",
	);

	const finalAt = entries.findLastIndex(isFinalAnswer);

	checks.check("session records the envelope with the letter id", at >= 0, receipt.messageId);
	checks.check(
		"envelope relation is parent and kind is note",
		envelope?.details?.relation === "parent" && envelope?.details?.kind === "note",
	);
	checks.check(
		"envelope header is the runtime's",
		readJsonString(envelope?.content)?.startsWith(`Message ${receipt.messageId} from your parent root (`) === true,
	);
	checks.check(
		"envelope lands after the slow_step result and before the final answer",
		toolResultAt >= 0 && toolResultAt < at && at < finalAt,
		`tool result #${toolResultAt}, envelope #${at}, final #${finalAt}`,
	);
	checks.check("final answer follows the note", run.stdout.includes(code), code);
	checks.check("claimed letter is deleted once recorded", claimedLetters(files).length === 0);
	checks.check("no letter is left pending", pendingLetterIds(files).length === 0);
	checkExit(checks, run, files);
	printEvidence(run, files, entries, [receipt]);
}

async function scenarioCutoff(ctx, files, checks) {
	const code = token("OSPREY");
	const lateCode = token("PLOVER");
	const run = startChild(ctx, files, "cutoff");
	const holdAt = await waitForMarker(run, files, "settle-hold");

	checks.check("child reached agent_before_settle", holdAt !== undefined);

	const first = await sendLetter(
		recipient(files),
		sender(files),
		note(`Change of plan: end your final report with the code word ${code}.`),
	);

	checks.check("receipt for the settle-time note is accepted", first.verdict === "accepted", first.text);
	const aliveAtLateSend = !run.exit;

	const late = await sendLetter(
		recipient(files),
		sender(files),
		note(`Also add the code word ${lateCode} to your final report.`),
	);

	checks.check("child was still running its last turn when the late note was written", aliveAtLateSend);
	checks.check("late note is queued after the cutoff", late.verdict === "queued", late.text);
	await waitForExit(run, files);
	const entries = parseJsonl(files.childSession);
	const at = envelopeIndex(entries, first.messageId);
	const firstFinalAt = entries.findIndex(isFinalAnswer);
	const lastFinalAt = entries.findLastIndex(isFinalAnswer);

	checks.check("session records the settle-time envelope with the letter id", at >= 0, first.messageId);
	checks.check(
		"the cutoff envelope follows a final answer and one more turn answers it",
		firstFinalAt >= 0 && firstFinalAt < at && at < lastFinalAt,
		`first final #${firstFinalAt}, envelope #${at}, last final #${lastFinalAt}`,
	);
	checks.check("final answer follows the settle-time note", run.stdout.includes(code), code);
	checks.check("session does not record the late note", envelopeIndex(entries, late.messageId) === -1);
	checks.check("final answer does not know the late note", !run.stdout.includes(lateCode));
	checks.check(
		"late note stays queued in the inbox",
		JSON.stringify(pendingLetterIds(files)) === JSON.stringify([late.messageId]),
	);
	checks.check("claimed settle-time letter is deleted once recorded", claimedLetters(files).length === 0);
	checkExit(checks, run, files);
	printEvidence(run, files, entries, [first, late]);
}

async function scenarioOff(ctx, files, checks) {
	const code = token("BITTERN");
	const run = startChild(ctx, files, "off");
	const toolStartedAt = await waitForMarker(run, files, "slow-step-started");

	checks.check("child opened slow_step", toolStartedAt !== undefined);

	const receipt = await sendLetter(
		recipient(files),
		sender(files),
		note(`Change of plan: end your final report with the code word ${code}.`),
	);

	checks.check("receipt is queued: no receiver claims the letter", receipt.verdict === "queued", receipt.text);
	await waitForExit(run, files);
	const entries = parseJsonl(files.childSession);

	checks.check("session records no envelope", envelopeEntries(entries).length === 0);
	checks.check("final answer does not know the note", !run.stdout.includes(code));
	checks.check(
		"letter stays unclaimed in the inbox",
		JSON.stringify(pendingLetterIds(files)) === JSON.stringify([receipt.messageId]),
	);
	checks.check("nothing was claimed", claimedLetters(files).length === 0);
	checkExit(checks, run, files);
	printEvidence(run, files, entries, [receipt]);
}

const RUNNERS = { on: scenarioOn, cutoff: scenarioCutoff, off: scenarioOff };

function selectedScenarios() {
	const names = process.argv.slice(2);

	for (const name of names) {
		if (!SCENARIOS.includes(name))
			throw new Error(`Unknown scenario ${JSON.stringify(name)}; choose from ${SCENARIOS.join(", ")}.`);
	}

	return names.length > 0 ? names : SCENARIOS;
}

const scenarios = selectedScenarios();

const ctx = setup("parent-message");

const results = [];

try {
	console.log(`model ${ctx.model}; scenarios ${scenarios.join(", ")}`);

	for (const scenario of scenarios) {
		const workDir = join(ctx.tmpRoot, `work-${scenario}`);

		const files = {
			workDir,
			markers: join(ctx.tmpRoot, `markers-${scenario}`),
			fixture: join(ctx.tmpRoot, "slow-step-fixture.ts"),
			parentSession: join(ctx.sessionDir, "parent.jsonl"),
			childSession: join(ctx.sessionDir, `${scenario}-child.jsonl`),
		};

		mkdirSync(workDir, { recursive: true });
		mkdirSync(files.markers, { recursive: true });
		writeFileSync(files.fixture, FIXTURE_SOURCE, "utf8");
		console.log(`\n== scenario ${scenario} ==`);
		const checks = createChecks(scenario);
		const startedAt = Date.now();

		// Scenarios share one config root and run one after another.
		// oxlint-disable-next-line no-await-in-loop
		await RUNNERS[scenario](ctx, files, checks);
		console.log(
			`  scenario took ${Math.round((Date.now() - startedAt) / 1000)} s; child session size ${existsSync(files.childSession) ? statSync(files.childSession).size : 0} bytes`,
		);
		results.push(...checks.results);
	}
} finally {
	for (const run of startedRuns) if (!run.exit) run.child.kill("SIGKILL");
	ctx.cleanup();
}

const failed = results.filter((result) => !result.ok);

console.log(`\n${results.length - failed.length}/${results.length} checks passed`);

if (failed.length > 0) {
	for (const result of failed) console.log(`FAIL [${result.scenario}] ${result.name}`);
	process.exitCode = 1;
}
