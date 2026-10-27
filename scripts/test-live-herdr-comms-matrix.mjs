#!/usr/bin/env node
/**
 * Live TUI scenarios of the tree-messaging validation matrix (ADR 0006), in
 * Herdr panes. The pi -p scenarios are in test-e2e-live-comms-matrix.mjs; these
 * need a TUI parent with prompts submitted after startup.
 *
 * - reload: the parent launches an async background child that holds in
 *   `hold_step`. The harness runs `/reload` in the idle parent, then releases
 *   the child, which sends the parent a `request`. After the reload exactly one
 *   receiver consumes the inbox: the parent session records the request once
 *   (one envelope with its letter id), the receipt says the request starts a
 *   turn, and the parent starts a run for it.
 * - escape: the parent launches an async background child, then calls
 *   `parent_hold` (a fixture tool that holds the parent's run). The child
 *   sends a note while the tool runs (receipt: accepted, naming the open tool);
 *   the harness presses Escape before the next tool boundary. Ticket 05 (shown
 *   again after Escape) is not merged, so whether the envelope is in the parent
 *   transcript after the abort is recorded, not asserted. Asserted: the child's
 *   final result still reaches the parent after the next prompt.
 * - observe-wake: the parent launches an interactive child that replies and
 *   idles. The parent calls `subagent_status` on it (it must show the child
 *   idle), then sends a `request`; the receipt says the request starts a turn
 *   and the child answers it.
 *
 * Verdicts come from the parent and child session JSONL (letter ids, custom
 * message types, receipt details) and from fixture event logs (run starts and
 * settles, holds). PI_SUBAGENT_LIVE_EVIDENCE_DIR receives a summary, the
 * sessions and the logs per scenario.
 *
 * Needs Herdr and a model: PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1
 * PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] node scripts/test-live-herdr-comms-matrix.mjs [reload] [escape] [observe-wake]
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { isJsonObject, readJsonString } from "../src/session/session-json.ts";
import {
	agentFrontmatter,
	createChecks,
	envelopeEntries,
	envelopeIndex,
	extensionSource,
	prepareMatrixRoot,
	readAgentEvents,
	readSessionMarkers,
	releaseAll,
	resultText,
	saveEvidence,
	timeline,
	toolResults,
	waitForHold,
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

const SCRIPT_NAME = "test-live-herdr-comms-matrix";

const SCENARIOS = ["reload", "escape", "observe-wake"];

const STEP_TIMEOUT_MS = 240_000;

const POLL_MS = 500;

/** How long the parent's fixture tool holds its run in the escape scenario unless Escape ends it. */
const PARENT_HOLD_MS = 120_000;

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

/** Close child surfaces: an interactive child opens its own Herdr tab, labelled with its title or agent. */
function closeTabsLabelled(needles) {
	const result = herdrResult("tab list", ["tab", "list"]);

	for (const tab of Array.isArray(result.tabs) ? result.tabs : []) {
		const label = readJsonString(tab?.label) ?? "";

		if (needles.some((needle) => label.includes(needle))) closeQuiet("tab", readJsonString(tab.tab_id));
	}
}

function getScreen(paneId) {
	try {
		return runHerdr(["pane", "read", paneId, "--source", "recent", "--lines", "100", "--format", "text"]);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** The parent's fixture: run events in `parent-events.jsonl`, and `parent_hold`, a tool that holds the run. */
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
  pi.on("session_shutdown", (event) => log({ event: "session_shutdown", reason: event?.reason ?? null }));
  pi.on("agent_start", () => log({ event: "agent_start" }));
  pi.on("agent_settled", (event) => log({ event: "agent_settled", aborted: event?.aborted === true }));
  pi.registerTool({
    name: "parent_hold",
    label: "Parent hold",
    description: "Runs the parent's long step and returns when it is done.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_id, _params, signal) {
      log({ event: "parent_hold_started" });
      await new Promise((done) => {
        const timer = setTimeout(done, ${PARENT_HOLD_MS});
        signal?.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
      });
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

function isIdle(events) {
	return events.length === 0 || events.at(-1)?.event === "agent_settled" || events.at(-1)?.event === "session_start";
}

function buildParentCommand(ctx, run) {
	const env = [
		rootIsolationBlankAssignments(),
		"PI_SUBAGENT_DISABLE_AMBIENT_AWARENESS=1",
		"PI_SUBAGENT_MUX=herdr",
		"PI_SUBAGENT_HERDR_PLACEMENT=tab",
		"PI_SUBAGENT_DISABLE_MESSAGING=",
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
	];

	args.push("-e", shellQuote(run.parentFixture), "--session-dir", shellQuote(run.sessionDir), "--no-context-files");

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
async function prompt(run, text, recorded = (events) => getUserText(events).includes(text)) {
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

			if (recorded(findParent(run).events)) return;
		}
	}
	/* oxlint-enable no-await-in-loop */

	throw new Error(`The parent never took the prompt:\n${getScreen(run.parentPane)}`);
}

function launchPrompt(run, agent, name, task) {
	return `${run.marker}: call subagent once with name "${name}", agent "${agent}", title "${name}", and task "${task}". Then end your turn.`;
}

function childSession(run, agent) {
	const marker = readSessionMarkers(run.markers, agent)[0];

	return { marker, file: marker?.sessionEnv, events: marker ? parseJsonl(marker.sessionEnv) : [] };
}

function childMessageResult(run, agent) {
	return readAgentEvents(run.markers, agent).find((event) => event.event === "message-result");
}

/** The parent entries that carry a child's final result. */
function resultEntries(events) {
	return events.filter((event) => event.type === "custom_message" && event.customType === "subagent_result");
}

/** (h) /reload while a background child runs; after it, one receiver records the child's request once and wakes once. */
async function scenarioReload(ctx, run, checks) {
	const AGENT = "comms-reload-child";
	const code = `REDSHANK-${process.pid}`;

	writeAgent(
		ctx.agentsDir,
		AGENT,
		agentFrontmatter(ctx, AGENT, "Live probe that holds, then asks its parent.", { async: "true" }),
		"You are a probe in a live test. Follow the task exactly.",
	);
	const task = `1. Call the hold_step tool exactly once. 2. Then call subagent_message once with to parent, kind request, and message: Reply with one line that says ${code}. 3. Then reply with one line: FINISHED.`;

	await prompt(run, launchPrompt(run, AGENT, "reload-probe", task));
	await waitForHold(run.markers, AGENT, undefined, STEP_TIMEOUT_MS);
	await prompt(run, "/reload", () =>
		parentEvents(run).some((event) => event.event === "session_start" && event.reason === "reload"),
	);
	await waitFor(
		"the reload to finish",
		() => (parentEvents(run).filter((event) => event.event === "session_start").length >= 2 ? true : undefined),
		run,
		60_000,
	);
	const reloadAt = Date.now();

	releaseAll(run.markers);
	const sent = await waitFor("the child's request receipt", () => childMessageResult(run, AGENT), run);
	const letterId = sent.details?.messageId;

	await waitFor(
		"the parent to record the child's result",
		() => (resultEntries(findParent(run).events).length > 0 ? true : undefined),
		run,
	);
	await waitFor("the parent to settle", () => (isIdle(parentEvents(run)) ? true : undefined), run);
	const parent = findParent(run);
	const recorded = envelopeEntries(parent.events).filter((entry) => entry.details?.letterId === letterId);
	const starts = parentEvents(run).filter((event) => event.event === "agent_start" && event.at >= reloadAt);
	const child = childSession(run, AGENT);

	checks.check(
		"the parent reloaded",
		parentEvents(run).some((event) => event.event === "session_shutdown" && event.reason === "reload"),
	);
	checks.check("the child's request was accepted", sent.details?.verdict === "accepted", sent.text);
	checks.check(
		"the receipt says the request starts a turn",
		sent.details?.text?.startsWith("Accepted by parent (idle; this request starts a turn)") === true,
		sent.details?.text,
	);
	checks.check(
		"the parent records the request exactly once",
		recorded.length === 1,
		`${recorded.length} envelopes for ${letterId}`,
	);
	checks.check(
		"the envelope relation is child and kind request",
		recorded[0]?.details?.relation === "child" && recorded[0]?.details?.kind === "request",
	);
	checks.check("the parent started a run after the reload", starts.length >= 1, `${starts.length} runs`);
	checks.record("parent runs after the reload (the request wake, then the child's result)", starts.length);

	return {
		parent,
		child,
		summary: { letterId, receipt: sent, parentEvents: parentEvents(run), parentTimeline: timeline(parent.events) },
	};
}

/** (i) Escape while the parent holds a tool and a child's note waits as a steer. */
async function scenarioEscape(ctx, run, checks) {
	const AGENT = "comms-escape-child";

	writeAgent(
		ctx.agentsDir,
		AGENT,
		agentFrontmatter(ctx, AGENT, "Live probe that notes its parent, then holds.", { async: "true" }),
		"You are a probe in a live test. Follow the task exactly.",
	);

	const task =
		"1. Call subagent_message once with to parent, kind note, and message: Escape probe checkpoint. 2. Then call the hold_step tool exactly once. 3. Then reply with one line: FINISHED.";

	await prompt(
		run,
		`${launchPrompt(run, AGENT, "escape-probe", task).replace(" Then end your turn.", "")} After the subagent call returns, call the parent_hold tool once, then end your turn.`,
	);
	await waitFor(
		"the parent to open parent_hold",
		() => parentEvents(run).find((event) => event.event === "parent_hold_started"),
		run,
	);
	const sent = await waitFor("the child's note receipt", () => childMessageResult(run, AGENT), run);

	runHerdr(["pane", "send-keys", run.parentPane, "Escape"]);
	await waitFor("the parent to settle after Escape", () => (isIdle(parentEvents(run)) ? true : undefined), run, 60_000);
	const afterAbort = findParent(run);
	const letterId = sent.details?.messageId;

	checks.check("the child's note was accepted", sent.details?.verdict === "accepted", sent.text);
	checks.check(
		"the receipt names the parent's open tool",
		/^Accepted by parent \(running parent_hold for \d+s\)/.test(sent.details?.text ?? ""),
		sent.details?.text,
	);
	checks.check(
		"Escape aborted the parent's run",
		parentEvents(run).some((event) => event.event === "agent_settled" && event.aborted),
		JSON.stringify(parentEvents(run).slice(-3)),
	);
	checks.record(
		"envelope in the parent transcript after the abort (ticket 05 not merged)",
		envelopeIndex(afterAbort.events, letterId) >= 0,
	);
	releaseAll(run.markers);
	await prompt(run, "Wait for your subagent's result; when it arrives, reply with one line: RESULT SEEN.");
	await waitFor(
		"the child's result after the next prompt",
		() => (resultEntries(findParent(run).events).length > 0 ? true : undefined),
		run,
	);
	const parent = findParent(run);

	checks.check(
		"the child's final result reaches the parent after the next prompt",
		resultEntries(parent.events).length > 0,
	);
	checks.record("envelope in the parent transcript at the end", envelopeIndex(parent.events, letterId) >= 0);

	return {
		parent,
		child: childSession(run, AGENT),
		summary: { letterId, receipt: sent, parentEvents: parentEvents(run), parentTimeline: timeline(parent.events) },
	};
}

/** (j) An idle interactive child seen with subagent_status, then woken by a request. */
async function scenarioObserveWake(ctx, run, checks) {
	const AGENT = "comms-idle-child";
	const ready = `IDLE_READY_${process.pid}`;
	const code = `WHIMBREL-${process.pid}`;

	writeAgent(
		ctx.agentsDir,
		AGENT,
		agentFrontmatter(ctx, AGENT, "Live interactive probe that idles.", {
			mode: "interactive",
			async: "true",
			"auto-exit": "false",
			"parent-close-policy": "terminate",
		}),
		`Reply with exactly ${ready} and end your turn. Then wait: your parent may send you messages. Answer a request in one line.`,
	);
	await prompt(run, launchPrompt(run, AGENT, "idle-probe", "Follow your built-in instructions."));
	await waitFor(
		"the child to reply and idle",
		() => {
			const settled = readAgentEvents(run.markers, AGENT).at(-1)?.event === "agent_settled";

			return settled && childSession(run, AGENT).events.some((event) => event.message?.role === "assistant")
				? true
				: undefined;
		},
		run,
	);
	await prompt(run, 'Call subagent_status once with who "idle-probe". Then end your turn.');

	const status = await waitFor(
		"the status result",
		() => toolResults(findParent(run).events, "subagent_status")[0]?.entry.message,
		run,
	);

	const statusText = resultText(status);

	checks.check(
		"subagent_status shows the child idle",
		status.isError !== true && /^state: idle/m.test(statusText),
		statusText,
	);
	await prompt(
		run,
		`Call subagent_message once with to "idle-probe", kind "request", and message "Reply with one line that says ${code}." Then end your turn.`,
	);

	const receipt = await waitFor(
		"the request receipt",
		() => toolResults(findParent(run).events, "subagent_message")[0]?.entry.message,
		run,
	);

	const letterId = receipt.details?.messageId;

	const answered = await waitFor(
		"the child to answer the request",
		() => {
			const child = childSession(run, AGENT);
			const at = envelopeIndex(child.events, letterId);

			return at >= 0 && child.events.slice(at + 1).some((event) => event.message?.role === "assistant")
				? child
				: undefined;
		},
		run,
	);

	checks.check(
		"the request was accepted and starts a turn",
		receipt.details?.verdict === "accepted" &&
			resultText(receipt).startsWith("Accepted by idle-probe (idle; this request starts a turn)"),
		resultText(receipt),
	);
	checks.check(
		"the child records the request (relation parent)",
		answered.events[envelopeIndex(answered.events, letterId)]?.details?.relation === "parent",
	);
	checks.check(
		"a run started in the child after the request",
		readAgentEvents(run.markers, AGENT).filter((event) => event.event === "agent_start").length >= 2,
	);

	return {
		parent: findParent(run),
		child: answered,
		summary: { status: statusText, receipt: resultText(receipt), letterId },
	};
}

const RUNNERS = { reload: scenarioReload, escape: scenarioEscape, "observe-wake": scenarioObserveWake };

async function runScenario(ctx, name) {
	const run = {
		marker: `LIVE_COMMS_MATRIX_${name}_${Date.now()}`,
		workDir: join(ctx.tmpRoot, "work", name),
		sessionDir: join(ctx.tmpRoot, "sessions", name),
		markers: join(ctx.tmpRoot, "markers", name),
		logDir: join(ctx.tmpRoot, "logs", name),
		parentFixture: join(ctx.tmpRoot, `parent-fixture-${name}.ts`),
		parentPane: "",
		parentTab: "",
	};

	for (const dir of [run.workDir, run.sessionDir, run.markers, run.logDir]) mkdirSync(dir, { recursive: true });
	writeParentFixture(run.parentFixture, run.logDir);
	const checks = createChecks(name);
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
		runHerdr(["pane", "run", run.parentPane, buildParentCommand(ctx, run)]);
		await waitFor(
			"the parent Pi to start",
			() => (/escape interrupt|ctrl\+o|Model scope:/.test(getScreen(run.parentPane)) ? true : undefined),
			run,
			30_000,
		);
		result = await RUNNERS[name](ctx, run, checks);
	} catch (error) {
		checks.check("scenario ran to the end", false, error instanceof Error ? error.message : String(error));
	} finally {
		releaseAll(run.markers);
		closeTabsLabelled(["idle-probe", "comms-idle-child"]);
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

async function main() {
	if (process.env.PI_SUBAGENT_ALLOW_LIVE_WINDOWS !== "1" || !process.env.PI_SUBAGENT_LIVE_MODEL) {
		console.log(
			`SKIP ${SCRIPT_NAME}: set PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking]. No Herdr surfaces were created.`,
		);

		return;
	}

	const names = process.argv.slice(2);

	for (const name of names) {
		if (!SCENARIOS.includes(name))
			throw new Error(`Unknown scenario ${JSON.stringify(name)}; choose from ${SCENARIOS.join(", ")}.`);
	}

	const status = JSON.parse(runHerdr(["status", "server", "--json"]));

	if (status.running !== true || status.compatible !== true)
		throw new Error(`Herdr server is not ready: ${JSON.stringify(status)}`);
	const releaseLock = acquireLiveWindowLock(SCRIPT_NAME);
	const ctx = setup("herdr-comms-matrix");
	const rows = [];

	try {
		prepareMatrixRoot(ctx);

		for (const name of names.length > 0 ? names : SCENARIOS) {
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
