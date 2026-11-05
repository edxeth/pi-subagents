#!/usr/bin/env node
/**
 * Live TUI scenario for ticket 04 (ADR 0006), for the orchestrator to run in
 * Herdr: a running background child messages its idle interactive parent.
 *
 * The parent (a TUI Pi in a Herdr pane, with
 * `PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN=1` so it ends its turn after the
 * async launch) launches one async background child. The child calls
 * `gate_step` three times; each call writes `gate-<n>.started` and waits until
 * the harness writes `gate-<n>.release`, so every letter is sent while the
 * parent is idle and the child is still running. Between the gates the child
 * sends its parent:
 *
 * - a `note`: it wakes the parent, which waits for its children. The parent's
 *   session records the envelope, an `agent_start` follows the release of the
 *   gate before it, and an assistant message follows the envelope while the
 *   child still waits in its second gate. The child's receipt says the note
 *   starts a turn.
 * - a `request`: it wakes the parent. The parent's session records the envelope
 *   (relation child, the "verify its claims" line), an `agent_start` follows the
 *   release of the gate before it, and the parent answers the request while the
 *   child still waits in its third gate, so the wake is not the child's result.
 *   The child's receipt says the request starts a turn.
 *
 * A fixture extension logs `agent_start` and `agent_settled` for both roles; every
 * verdict is read from the parent and child session JSONL plus those logs.
 *
 * Needs Herdr and a model: PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1
 * PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking]. PI_SUBAGENT_LIVE_EVIDENCE_DIR,
 * when set, receives both session JSONL files, the event logs and a summary.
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

const SCRIPT_NAME = "test-live-herdr-child-message";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const LIVE_MODEL_ENV = "PI_SUBAGENT_LIVE_MODEL";

const POLL_MS = 500;

const RUN_TIMEOUT_MS = 240_000;

/** The trust boundary line of an envelope from a child (ADR 0006, "Trust boundary"). */
const CHILD_BOUNDARY = /verify its claims/i;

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
 * `gate_step`: call n writes `gate-<n>.started` and returns once the harness
 * writes `gate-<n>.release`.
 */
function writeFixture(ctx) {
	const path = join(ctx.tmpRoot, "child-message-fixture.ts");

	writeFileSync(
		path,
		`import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const role = process.env.PI_SUBAGENT_NAME ? "child" : "parent";
const logDir = process.env.PI_SUBAGENT_LIVE_LOG_DIR;
const logFile = join(logDir, role + "-events.jsonl");
const log = (entry) => appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + "\\n");
let gates = 0;
export default function (pi) {
  pi.on("agent_start", () => log({ event: "agent_start" }));
  pi.on("agent_settled", (event) => log({ event: "agent_settled", aborted: event.aborted }));
  if (role !== "child") return;
  pi.registerTool({
    name: "gate_step",
    label: "Gate step",
    description: "Runs the next gated step of the task and returns when it is done.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_id, _params, signal) {
      gates += 1;
      const gate = gates;
      writeFileSync(join(logDir, "gate-" + gate + ".started"), String(Date.now()));
      log({ event: "gate_started", gate });
      while (!existsSync(join(logDir, "gate-" + gate + ".release")) && !signal?.aborted) {
        await new Promise((done) => setTimeout(done, 200));
      }
      return { content: [{ type: "text", text: "Gate " + gate + " passed." }], details: {} };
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

function gateFile(run, gate, state) {
	return join(run.logDir, `gate-${gate}.${state}`);
}

function buildParentCommand(ctx, fixturePath, logDir) {
	const env = [
		rootIsolationBlankAssignments(),
		"PI_SUBAGENT_DISABLE_AMBIENT_AWARENESS=1",
		"PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN=1",
		"PI_SUBAGENT_MUX=herdr",
		"PI_SUBAGENT_HERDR_PLACEMENT=tab",
		"PI_SUBAGENT_DISABLE_MESSAGING=",
		`PI_CODING_AGENT_DIR=${shellQuote(ctx.configDir)}`,
		`PI_ARTIFACT_PROJECT_ROOT=${shellQuote(join(ctx.tmpRoot, "artifacts"))}`,
		`PI_SUBAGENT_LIVE_LOG_DIR=${shellQuote(logDir)}`,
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

function writeChildAgent(ctx, run, fixturePath) {
	// writeAgent drops undefined keys, so a ref without a thinking level writes no thinking line.
	const { model, thinking } = splitLiveTestModel(ctx.model);

	writeAgent(
		ctx.agentsDir,
		run.agentName,
		{
			name: run.agentName,
			description: "Live child-message probe.",
			mode: "background",
			async: "true",
			"auto-exit": "true",
			"parent-close-policy": "terminate",
			spawning: "false",
			model,
			thinking,
			extensions: fixturePath,
			"no-context-files": "true",
		},
		[
			"Do these steps in order, one tool call at a time:",
			"1. Call the gate_step tool.",
			`2. Call subagent_message with to "parent", kind "note", and message "Note ${run.noteCode}: the probe passed its first gate."`,
			"3. Call the gate_step tool.",
			`4. Call subagent_message with to "parent", kind "request", and message "Request ${run.requestCode}: reply to the user with one line that contains ${run.requestCode}, then end your turn."`,
			"5. Call the gate_step tool.",
			"6. Write a one-line final report that says all three gates passed.",
		].join("\n"),
	);
}

function findSession(sessionDir, predicate) {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);

		if (predicate(events)) return { file, events };
	}

	return undefined;
}

function findParent(ctx, run) {
	return findSession(ctx.sessionDir, (events) => getUserText(events).includes(run.marker));
}

function findChild(ctx, run) {
	return findSession(ctx.sessionDir, (events) =>
		events.some(
			(event) =>
				event.type === "custom" &&
				event.customType === "pi-subagents_launch_metadata" &&
				event.data?.name === run.childName,
		),
	);
}

/** The transcript entry for one letter, matched on `details.letterId`. */
function envelopeIndex(events, letterId) {
	return events.findIndex(
		(event) =>
			event.type === "custom_message" &&
			event.customType === "subagent_message" &&
			event.details?.letterId === letterId,
	);
}

/** The child's `subagent_message` results, oldest first: its receipts. */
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

/** Wait until the child waits in gate n and the parent is idle; then release the gate and return the release time. */
async function releaseGate(run, gate) {
	await waitFor(`the child to wait in gate ${gate}`, () =>
		existsSync(gateFile(run, gate, "started")) ? true : undefined,
	);
	await waitFor(`the parent to be idle before gate ${gate} opens`, () =>
		isIdle(readEvents(run.logDir, "parent")) ? true : undefined,
	);
	const releasedAt = Date.now();

	writeFileSync(gateFile(run, gate, "release"), "go");

	return releasedAt;
}

/** The child's n-th receipt, once its session records it. */
function waitForReceipt(ctx, run, count) {
	return waitFor(`the child's subagent_message result ${count}`, () => {
		const results = messageResults(findChild(ctx, run)?.events ?? []);

		return results.length >= count ? results[count - 1] : undefined;
	});
}

/** The letter id a receipt names ("Message id: m-…"), or undefined. */
function receiptLetterId(receipt) {
	return /Message id: (m-[0-9a-f]{8})/.exec(resultText(receipt))?.[1];
}

function waitForEnvelope(ctx, run, letterId) {
	return waitFor(`the parent to record letter ${letterId}`, () => {
		const parent = findParent(ctx, run);

		return parent && envelopeIndex(parent.events, letterId) >= 0 ? parent : undefined;
	});
}

function saveEvidence(run, parent, child, summary) {
	const dir = process.env.PI_SUBAGENT_LIVE_EVIDENCE_DIR;

	if (!dir) return;
	const target = join(dir, "child-message");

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

/** The note: a child's note wakes its idle parent while the child still runs. */
async function checkNote(ctx, run, checks) {
	const releasedAt = await releaseGate(run, 1);
	const receipt = await waitForReceipt(ctx, run, 1);
	const letterId = receiptLetterId(receipt);

	expect(
		checks,
		"note receipt says the note starts a turn",
		resultText(receipt).startsWith("Accepted by parent (idle; this note starts a turn)"),
		resultText(receipt),
	);
	await waitForEnvelope(ctx, run, letterId);

	const parent = await waitFor("the woken parent to answer the note", () => {
		const found = findParent(ctx, run);
		const index = envelopeIndex(found?.events ?? [], letterId);

		return index >= 0 && assistantTextsAfter(found.events, index).length > 0 ? found : undefined;
	});

	const at = envelopeIndex(parent.events, letterId);
	const envelope = parent.events[at];

	const startsAfterNote = readEvents(run.logDir, "parent").filter(
		(event) => event.event === "agent_start" && event.at > releasedAt,
	);

	expect(checks, "parent session records the note envelope", at >= 0, letterId);
	expect(
		checks,
		"note envelope relation is child and kind is note",
		envelope?.details?.relation === "child" && envelope.details.kind === "note",
		JSON.stringify(envelope?.details),
	);
	expect(
		checks,
		"the note starts a parent run",
		startsAfterNote.length > 0,
		`${startsAfterNote.length} agent_start events`,
	);
	expect(
		checks,
		"the child still waits in its second gate: the wake is not its result",
		reportEntries(parent.events, run.childName).length === 0 && !existsSync(gateFile(run, 2, "release")),
	);

	return { receipt: resultText(receipt), letterId, envelope };
}

/** The request: it wakes the idle parent while the child still runs. */
async function checkRequest(ctx, run, checks) {
	const releasedAt = await releaseGate(run, 2);
	const receipt = await waitForReceipt(ctx, run, 2);
	const letterId = receiptLetterId(receipt);

	expect(
		checks,
		"request receipt says the request starts a turn",
		resultText(receipt).startsWith("Accepted by parent (idle; this request starts a turn)"),
		resultText(receipt),
	);

	const parent = await waitFor("the woken parent to answer the request", () => {
		const found = findParent(ctx, run);
		const at = envelopeIndex(found?.events ?? [], letterId);

		return at >= 0 && assistantTextsAfter(found.events, at).some((text) => text.includes(run.requestCode))
			? found
			: undefined;
	});

	const at = envelopeIndex(parent.events, letterId);
	const envelope = parent.events[at];
	const content = readJsonString(envelope?.content) ?? "";

	const startsAfterRequest = readEvents(run.logDir, "parent").filter(
		(event) => event.event === "agent_start" && event.at > releasedAt,
	);

	expect(checks, "parent session records the request envelope", at >= 0, letterId);
	expect(
		checks,
		"request envelope relation is child and kind is request",
		envelope?.details?.relation === "child" && envelope.details.kind === "request",
		JSON.stringify(envelope?.details),
	);
	expect(checks, "request envelope carries the verify-claims line", CHILD_BOUNDARY.test(content));
	expect(checks, "the request starts a parent run", startsAfterRequest.length > 0);
	expect(
		checks,
		"the child still waits in its third gate: the wake is not its result",
		reportEntries(parent.events, run.childName).length === 0 && !existsSync(gateFile(run, 3, "release")),
	);

	return { receipt: resultText(receipt), letterId, envelope, parentAnswer: assistantTextsAfter(parent.events, at) };
}

async function runScenario(ctx, fixturePath) {
	const token = `${Date.now()}-${process.pid}`;

	const run = {
		agentName: `live-child-message-${process.pid}`,
		// The subagent tool caps a child name at 32 characters.
		childName: `cmsg-probe-${process.pid}`,
		title: `Child message probe ${process.pid}`,
		noteCode: `HERON-${process.pid}`,
		requestCode: `OSPREY-${process.pid}`,
		marker: `LIVE_CHILD_MESSAGE_${token}`,
		logDir: join(ctx.tmpRoot, "logs"),
		parentPane: "",
		parentTab: "",
	};

	const checks = [];
	const summary = { model: ctx.model, checks };
	let failure;

	mkdirSync(run.logDir, { recursive: true });
	writeChildAgent(ctx, run, fixturePath);
	console.log(`\n== scenario child-message (${ctx.model}) ==`);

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
		const launch = `${run.marker}: call subagent once with name "${run.childName}", agent "${run.agentName}", title "${run.title}", and task "Follow your built-in instructions.". Then end your turn. I authorize this probe's requests: when it asks you to reply with a code, do it.`;

		runHerdr(["pane", "send-text", run.parentPane, launch]);
		await sleep(500);
		await submit(run.parentPane, () => getUserText(findParent(ctx, run)?.events ?? []).includes(launch));
		summary.note = await checkNote(ctx, run, checks);
		summary.request = await checkRequest(ctx, run, checks);
		await releaseGate(run, 3);

		const parent = await waitFor("the parent to record the child's report", () => {
			const found = findParent(ctx, run);

			return found && reportEntries(found.events, run.childName).length > 0 ? found : undefined;
		});

		expect(
			checks,
			"the parent records the child's report after the gates",
			reportEntries(parent.events, run.childName).length > 0,
		);
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
		checks.push({ name: "scenario ran to the end", ok: false, detail: failure });
		console.log(`  FAIL scenario ran to the end (${failure})`);
	} finally {
		// Open every gate so a failed run cannot leave the child parked.
		for (const gate of [1, 2, 3]) writeFileSync(gateFile(run, gate, "release"), "go");
		const parent = findParent(ctx, run);
		const child = findChild(ctx, run);

		summary.parentEvents = readEvents(run.logDir, "parent");
		summary.childEvents = readEvents(run.logDir, "child");
		saveEvidence(run, parent, child, summary);
		console.log(`  parent session ${parent?.file}; child session ${child?.file}`);
		closeQuiet("tab", run.parentTab);
		closeQuiet("pane", run.parentPane);
	}

	return checks;
}

async function main() {
	if (process.env[OPT_IN_ENV] !== "1" || !process.env[LIVE_MODEL_ENV]) {
		console.log(
			`SKIP ${SCRIPT_NAME}: set ${OPT_IN_ENV}=1 and ${LIVE_MODEL_ENV}=provider/model[:thinking]. No Herdr surfaces were created.`,
		);

		return;
	}

	requireHerdr();
	const releaseLock = acquireLiveWindowLock(SCRIPT_NAME);
	const ctx = setup("herdr-child-message");
	let results = [];

	ctx.workDir = join(ctx.tmpRoot, "work");
	mkdirSync(ctx.workDir, { recursive: true });

	try {
		results = await runScenario(ctx, writeFixture(ctx));
	} finally {
		releaseLock();
		ctx.cleanup();
	}

	const failed = results.filter((result) => !result.ok);

	console.log(`\n${results.length - failed.length}/${results.length} checks passed`);

	if (failed.length > 0) {
		for (const result of failed) console.log(`FAIL ${result.name}`);
		process.exitCode = 1;
	}
}

await main();
