#!/usr/bin/env node
/**
 * Live TUI scenarios of the tree-messaging validation matrix (ADR 0006), in
 * Herdr panes. The pi -p scenarios are in test-e2e-live-comms-matrix.mjs; these
 * need a TUI parent with prompts submitted after startup.
 *
 * - reload (h): the parent launches an async background child that holds in
 *   `hold_step`. The harness runs `/reload` in the idle parent, then releases
 *   the child, which sends the parent a `request`. After the reload exactly one
 *   receiver consumes the inbox: the parent session records the request once
 *   (one envelope with its letter id), the receipt says the request starts a
 *   turn, the parent starts a run for it, and no letter stays in the parent's
 *   inbox.
 * - escape (i): the parent launches an async background child, then calls
 *   `parent_hold` (a fixture tool that holds the parent's run). The child's
 *   first request is steered into the running parent (receipt "running
 *   parent_hold for ..."); it waits behind the tool call, so the parent
 *   session does not hold it yet. The harness presses Escape, which aborts the
 *   run and clears Pi's queues. ADR 0006 ("Recover"): the cleared letter is
 *   shown again without a turn, so the parent session records it exactly once
 *   and before the human's next prompt. ADR 0006 ("Interactive, run just
 *   stopped by Escape"): mail does not restart a run the human stopped. The
 *   child's second request is recorded without a turn (receipt "recorded
 *   without a turn because the session was stopped"), and no parent run starts
 *   in a quiet window; the human's next prompt runs normally and clears the
 *   stop, so the child's third request wakes the parent again ("idle; this
 *   request starts a turn").
 * - observe-wake (j): the parent launches an interactive child that replies
 *   and idles (`auto-exit: false`, a manual lifecycle: the child has no
 *   `subagent_done`, and the harness closes its tab). The parent calls
 *   `subagent_status` on it (it must show the child idle), then sends a
 *   `request`; the receipt says the request starts a turn and the child answers it.
 * - crash (k): the parent launches an async background child that holds in
 *   `hold_step`, then sends it a note. The child claims the note and steers it
 *   behind the open tool call (claimed, not recorded). The harness kills the
 *   child with SIGKILL (the pid is in its session marker), so the parent gets
 *   a failed result; then the parent resumes it with `subagent_resume` on the
 *   child's session file. ADR 0006 ("Recover"): the resumed child takes over
 *   the claimed letter, records it exactly once and deletes it; the parent
 *   holds one accepted receipt for it (the resume writes none), and the
 *   child's inbox ends with no pending, claimed or receipt file for it.
 *
 * Every agent file is written before the parent starts: the parent reads its
 * agent catalog at session start. The config root drops the copied
 * `theme` setting, since the user's themes folder is not copied. Child names
 * stay under the subagent tool's 32-character cap.
 *
 * Verdicts come from the parent and child session JSONL (letter ids, custom
 * message types, receipt details) and from fixture event logs (run starts and
 * settles, holds). PI_SUBAGENT_LIVE_EVIDENCE_DIR receives a summary, the
 * sessions and the logs per scenario.
 *
 * Needs Herdr and a model: PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1
 * PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] node scripts/test-live-herdr-comms-matrix.mjs [reload] [escape] [observe-wake] [crash]
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { isJsonObject, readJsonString } from "../src/session/session-json.ts";
import {
	agentFrontmatter,
	createChecks,
	envelopeEntries,
	envelopeIndex,
	extensionSource,
	inboxState,
	namesHoldingTool,
	prepareMatrixRoot,
	readAgentEvents,
	readSessionMarkers,
	releaseAgent,
	releaseAll,
	releaseHold,
	resultText,
	saveEvidence,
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

const SCRIPT_NAME = "test-live-herdr-comms-matrix";

const SCENARIOS = ["reload", "escape", "observe-wake", "crash"];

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

/** The parent's launch step; `name` stays under the subagent tool's 32-character cap. */
function launchPrompt(run, agent, name, then = "Then end your turn.") {
	return `${run.marker}: call subagent once with name "${name}", agent "${agent}", title "${name}", and task "Follow your built-in instructions.". ${then}`;
}

function childSession(run, agent) {
	const marker = readSessionMarkers(run.markers, agent)[0];

	return { marker, file: marker?.sessionEnv, events: marker ? parseJsonl(marker.sessionEnv) : [] };
}

/** The child's `subagent_message` results, oldest first, from its fixture log. */
function childMessageResults(run, agent) {
	return readAgentEvents(run.markers, agent).filter((event) => event.event === "message-result");
}

/** The parent entries that carry a child's final result. */
function resultEntries(events) {
	return events.filter((event) => event.type === "custom_message" && event.customType === "subagent_result");
}

/** The parent's own inbox, beside its session file (ADR 0006, "Transport"). */
function parentInboxLetters(parentFile) {
	const inbox = `${parentFile}.inbox`;

	return { pending: letterNames(inbox), claimed: letterNames(join(inbox, "claimed")) };
}

function letterNames(folder) {
	return existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".json")) : [];
}

const RELOAD_AGENT = "comms-reload-child";

const ESCAPE_AGENT = "comms-escape-child";

const IDLE_AGENT = "comms-idle-child";

const CRASH_AGENT = "comms-crash-child";

const RELOAD_CODE = `REDSHANK-${process.pid}`;

const ESCAPE_CODE = `SANDPIPER-${process.pid}`;

const IDLE_READY = `IDLE_READY_${process.pid}`;

/** How long the stopped parent must stay without a run after a request: a wake would show by then. */
const STOPPED_QUIET_WINDOW_MS = 20_000;

/**
 * Every agent the scenarios launch, written before any parent starts: Pi reads
 * the agent catalog at session start, so a file written later is "not found".
 * Background children deny `caller_ping` (it would end them early).
 */
function writeScenarioAgents(ctx) {
	const probeBody =
		"You are a probe in a live test. Follow the steps in your instructions exactly, one tool call at a time.";

	writeAgent(
		ctx.agentsDir,
		RELOAD_AGENT,
		agentFrontmatter(ctx, RELOAD_AGENT, "Live probe that holds, then asks its parent.", {
			async: "true",
			"deny-tools": "caller_ping",
		}),
		`${probeBody}\n\n1. Call the hold_step tool exactly once.\n2. Call subagent_message once with to "parent", kind "request" and message "Reply with one line that says ${RELOAD_CODE}.".\n3. Reply with one line: FINISHED.`,
	);
	writeAgent(
		ctx.agentsDir,
		ESCAPE_AGENT,
		agentFrontmatter(ctx, ESCAPE_AGENT, "Live probe that asks its parent three times between holds.", {
			async: "true",
			"deny-tools": "caller_ping",
		}),
		[
			probeBody,
			"",
			"1. Call the hold_step tool exactly once.",
			`2. Call subagent_message once with to "parent", kind "request" and message "First escape probe request: reply with one line ${ESCAPE_CODE}.".`,
			"3. Call the hold_step tool exactly once more.",
			'4. Call subagent_message once with to "parent", kind "request" and message "Second escape probe request: reply with one line SECOND SEEN.".',
			"5. Call the hold_step tool exactly once more.",
			'6. Call subagent_message once with to "parent", kind "request" and message "Third escape probe request: reply with one line THIRD SEEN.".',
			"7. Reply with one line: FINISHED.",
		].join("\n"),
	);
	writeAgent(
		ctx.agentsDir,
		CRASH_AGENT,
		agentFrontmatter(ctx, CRASH_AGENT, "Live probe that holds, then finishes.", {
			async: "true",
			"deny-tools": "caller_ping",
		}),
		`${probeBody}\n\n1. Call the hold_step tool exactly once.\n2. Reply with one line: FINISHED.`,
	);
	// A manual-lifecycle interactive child (auto-exit: false) has no subagent_done (src/tools/denied-tools.ts).
	writeAgent(
		ctx.agentsDir,
		IDLE_AGENT,
		agentFrontmatter(ctx, IDLE_AGENT, "Live interactive probe that idles.", {
			mode: "interactive",
			async: "true",
			"auto-exit": "false",
			"parent-close-policy": "terminate",
		}),
		`Reply with exactly ${IDLE_READY} and end your turn. Then wait: your parent may send you messages. Answer a request in one line and end your turn.`,
	);
}

/** (h) /reload while a background child holds; after it, one receiver records the child's request once and wakes once. */
async function scenarioReload(_ctx, run, checks) {
	const name = `reload-${process.pid}`;

	await prompt(run, launchPrompt(run, RELOAD_AGENT, name));
	await waitFor("the child to hold", () => waitForHoldNow(run, RELOAD_AGENT), run);
	// Pi's slash-command autocomplete may take the first Enter; prompt() presses Enter again until the reload starts.
	await prompt(run, "/reload", () =>
		parentEvents(run).some((event) => event.event === "session_shutdown" && event.reason === "reload"),
	);
	await waitFor(
		"the reload to finish",
		() =>
			parentEvents(run).some((event) => event.event === "session_start" && event.reason === "reload")
				? true
				: undefined,
		run,
		60_000,
	);
	const reloadAt = Date.now();

	releaseAll(run.markers);
	const sent = await waitFor("the child's request receipt", () => childMessageResults(run, RELOAD_AGENT)[0], run);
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
	const left = parent.file ? parentInboxLetters(parent.file) : undefined;

	checks.check(
		"the parent reloaded",
		parentEvents(run).some((event) => event.event === "session_shutdown" && event.reason === "reload"),
	);
	checks.check("the child's request was accepted", sent.details?.verdict === "accepted", sent.text);
	checks.check(
		"the receipt says the request starts a turn",
		sent.text?.startsWith("Accepted by parent (idle; this request starts a turn)") === true,
		sent.text,
	);
	checks.check(
		"exactly one consumer: the parent records the request once",
		recorded.length === 1,
		`${recorded.length} envelopes for ${letterId}`,
	);
	checks.check(
		"the envelope relation is child and kind request",
		recorded[0]?.details?.relation === "child" && recorded[0]?.details?.kind === "request",
	);
	checks.check("the parent started a run after the reload", starts.length >= 1, `${starts.length} runs`);
	checks.check(
		"no letter stays in the parent's inbox",
		left !== undefined && left.pending.length === 0 && left.claimed.length === 0,
		JSON.stringify(left),
	);
	checks.record("parent runs after the reload (the request wake, then the child's result)", starts.length);

	return {
		parent,
		child: childSession(run, RELOAD_AGENT),
		summary: { letterId, receipt: sent, parentEvents: parentEvents(run), parentTimeline: timeline(parent.events) },
	};
}

/** The first hold of one agent, or undefined; never waits. */
function waitForHoldNow(run, agent) {
	return readAgentEvents(run.markers, agent).find((event) => event.event === "hold-start") ? true : undefined;
}

/** The index of the user entry whose text holds `text`, or -1. */
function userEntryIndex(entries, text) {
	return entries.findIndex((entry) => entry.message?.role === "user" && resultText(entry.message).includes(text));
}

/** A session's envelopes for one letter id. */
function recordedCopies(entries, letterId) {
	return envelopeEntries(entries).filter((entry) => entry.details?.letterId === letterId);
}

/**
 * (i) A request steered into the running parent survives Escape: the parent
 * records it once after the stopped run, with no new run. A request during the
 * stop is recorded without a turn; after the human's next prompt, a request
 * wakes the parent again.
 */
async function scenarioEscape(_ctx, run, checks) {
	const name = `escape-${process.pid}`;
	const promptText = "Reply with one line: PROMPT SEEN. Call no tool.";

	await prompt(
		run,
		launchPrompt(
			run,
			ESCAPE_AGENT,
			name,
			"After the subagent call returns, call the parent_hold tool once, then end your turn.",
		),
	);
	await waitFor(
		"the parent to open parent_hold",
		() => parentEvents(run).find((event) => event.event === "parent_hold_started"),
		run,
	);
	await waitFor("the child to hold", () => waitForHoldNow(run, ESCAPE_AGENT), run);
	releaseHold(run.markers, ESCAPE_AGENT, 1);

	const first = await waitFor(
		"the child's first request receipt",
		() => childMessageResults(run, ESCAPE_AGENT)[0],
		run,
	);

	const firstId = first.details?.messageId;
	const beforeEscape = recordedCopies(findParent(run).events, firstId).length;
	const holding = parentEvents(run).filter((event) => event.event.startsWith("parent_hold_"));

	checks.check(
		"the first request is steered into the running parent",
		first.details?.verdict === "accepted" &&
			first.text?.startsWith("Accepted by parent (running parent_hold for ") === true,
		first.text,
	);
	checks.check(
		"the parent session does not hold the first request before Escape",
		beforeEscape === 0 && holding.length === 1 && holding[0].event === "parent_hold_started",
		`${beforeEscape} envelopes for ${firstId}; parent hold events ${holding.map((event) => event.event).join(",")}`,
	);
	const escapeAt = Date.now();

	runHerdr(["pane", "send-keys", run.parentPane, "Escape"]);

	const aborted = await waitFor(
		"the parent's aborted settle after Escape",
		() => parentEvents(run).find((event) => event.event === "agent_settled" && event.aborted && event.at >= escapeAt),
		run,
		60_000,
	);

	releaseHold(run.markers, ESCAPE_AGENT, 2);

	const second = await waitFor(
		"the child's second request receipt",
		() => childMessageResults(run, ESCAPE_AGENT)[1],
		run,
	);

	const secondId = second.details?.messageId;

	await sleep(STOPPED_QUIET_WINDOW_MS);
	const stopped = findParent(run);
	const runsWhileStopped = parentEvents(run).filter((event) => event.event === "agent_start" && event.at > aborted.at);

	checks.check(
		"after the stopped run the parent session records the first request exactly once",
		recordedCopies(stopped.events, firstId).length === 1,
		`${recordedCopies(stopped.events, firstId).length} envelopes for ${firstId}`,
	);
	checks.check(
		"the second request is recorded without a turn because the parent was stopped",
		second.details?.verdict === "accepted" &&
			second.text?.startsWith("Accepted by parent (recorded without a turn because the session was stopped)") === true,
		second.text,
	);
	checks.check(
		"the parent session records the second request once",
		recordedCopies(stopped.events, secondId).length === 1,
		`${recordedCopies(stopped.events, secondId).length} envelopes for ${secondId}`,
	);
	checks.check(
		"mail starts no parent run after Escape",
		runsWhileStopped.length === 0,
		`${runsWhileStopped.length} runs in ${Date.now() - aborted.at} ms after the aborted settle`,
	);

	const promptAt = Date.now();

	await prompt(run, promptText);

	const promptRun = await waitFor(
		"the parent's run for the human prompt to settle",
		() => {
			const events = parentEvents(run);
			const start = events.find((event) => event.event === "agent_start" && event.at >= promptAt);

			return start && isIdle(events) ? start : undefined;
		},
		run,
	);

	checks.check("the human's next prompt starts a run", promptRun !== undefined);
	const prompted = findParent(run);
	const promptIndex = userEntryIndex(prompted.events, promptText);
	const firstIndex = envelopeIndex(prompted.events, firstId);

	checks.check(
		"the cleared first request precedes the human's next prompt",
		firstIndex >= 0 && promptIndex > firstIndex,
		`first request entry #${firstIndex}, prompt entry #${promptIndex}`,
	);
	const releasedAt = Date.now();

	releaseHold(run.markers, ESCAPE_AGENT, 3);

	const third = await waitFor(
		"the child's third request receipt",
		() => childMessageResults(run, ESCAPE_AGENT)[2],
		run,
	);

	const wake = await waitFor(
		"the parent's run for the third request",
		() => parentEvents(run).find((event) => event.event === "agent_start" && event.at >= releasedAt),
		run,
	);

	checks.check(
		"after the prompt, a request wakes the parent again",
		third.text?.startsWith("Accepted by parent (idle; this request starts a turn)") === true && wake !== undefined,
		third.text,
	);
	await waitFor(
		"the child's final result",
		() => (resultEntries(findParent(run).events).length > 0 ? true : undefined),
		run,
	);
	await waitFor("the parent to settle", () => (isIdle(parentEvents(run)) ? true : undefined), run);
	const parent = findParent(run);

	const copies = [firstId, secondId, third.details?.messageId].map(
		(letterId) => recordedCopies(parent.events, letterId).length,
	);

	checks.check(
		"at the end the parent session holds each request exactly once",
		copies.every((count) => count === 1),
		`envelopes per request: ${copies.join(", ")}`,
	);
	const left = parent.file ? parentInboxLetters(parent.file) : undefined;

	checks.check(
		"no letter stays in the parent's inbox",
		left !== undefined && left.pending.length === 0 && left.claimed.length === 0,
		JSON.stringify(left),
	);

	return {
		parent,
		child: childSession(run, ESCAPE_AGENT),
		summary: {
			receipts: [first, second, third],
			parentEvents: parentEvents(run),
			parentTimeline: timeline(parent.events),
		},
	};
}

/** (j) An idle interactive child seen with subagent_status, then woken by a request. */
async function scenarioObserveWake(_ctx, run, checks) {
	const name = `idle-${process.pid}`;
	const code = `WHIMBREL-${process.pid}`;

	await prompt(run, launchPrompt(run, IDLE_AGENT, name));
	await waitFor(
		"the child to reply and idle",
		() => {
			const settled = readAgentEvents(run.markers, IDLE_AGENT).at(-1)?.event === "agent_settled";

			return settled && childSession(run, IDLE_AGENT).events.some((event) => event.message?.role === "assistant")
				? true
				: undefined;
		},
		run,
	);
	await prompt(run, `Call subagent_status once with who "${name}". Then end your turn.`);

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
		`Call subagent_message once with to "${name}", kind "request", and message "Reply with one line that says ${code}." Then end your turn.`,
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
			const child = childSession(run, IDLE_AGENT);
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
			resultText(receipt).startsWith(`Accepted by ${name} (idle; this request starts a turn)`),
		resultText(receipt),
	);
	checks.check(
		"the child records the request (relation parent)",
		answered.events[envelopeIndex(answered.events, letterId)]?.details?.relation === "parent",
	);
	checks.check(
		"a run started in the child after the request",
		readAgentEvents(run.markers, IDLE_AGENT).filter((event) => event.event === "agent_start").length >= 2,
	);

	return {
		parent: findParent(run),
		child: answered,
		summary: { status: statusText, receipt: resultText(receipt), letterId },
	};
}

/** Whether a process with this pid exists (EPERM: it exists, owned by someone else). */
function isAlive(pid) {
	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

/** The child's first `hold_step` and the session marker of the process that holds it, or undefined. */
function holdingProcess(run, agent) {
	const hold = readAgentEvents(run.markers, agent).find((event) => event.event === "hold-start");
	const marker = hold && readSessionMarkers(run.markers, agent).find((candidate) => candidate.pid === hold.pid);

	return marker ? { hold, marker } : undefined;
}

/** Whether `claimed/` holds exactly one file, and it is this letter's (`<order time>-<sequence>-<letter id>.json`). */
function claimedOnce(state, letterId) {
	return state.claimed.length === 1 && state.claimed[0].endsWith(`-${letterId}.json`);
}

/** A letter's receipt file in an inbox; the sender deletes it when it reads it. */
function receiptExists(inbox, letterId) {
	return existsSync(join(inbox, "receipts", `${letterId}.json`));
}

/**
 * (k) A child killed with SIGKILL after it claimed a note and before its
 * session recorded it: the resumed child records the note exactly once.
 */
async function scenarioCrash(_ctx, run, checks) {
	const name = `crash-${process.pid}`;
	const code = `TURNSTONE-${process.pid}`;

	await prompt(
		run,
		launchPrompt(
			run,
			CRASH_AGENT,
			name,
			"Then end your turn. If that subagent fails later, do not retry, resume or relaunch it unless I ask; end your turn.",
		),
	);
	const { hold, marker } = await waitFor("the child to hold", () => holdingProcess(run, CRASH_AGENT), run);
	const inbox = `${marker.sessionEnv}.inbox`;

	await prompt(
		run,
		`Call subagent_message once with to "${name}", kind "note", and message "Crash probe note: remember the code ${code}." Then end your turn.`,
	);

	const receipt = await waitFor(
		"the note's receipt",
		() => toolResults(findParent(run).events, "subagent_message")[0]?.entry.message,
		run,
	);

	const letterId = receipt.details?.messageId;
	const receiptLine = resultText(receipt);
	const beforeKill = inboxState(inbox);

	checks.check(
		"the note is accepted by the running child",
		receipt.details?.verdict === "accepted" && namesHoldingTool(receiptLine, name, hold),
		receiptLine,
	);
	checks.check(
		"before the kill the note is claimed and not recorded",
		claimedOnce(beforeKill, letterId) && envelopeIndex(parseJsonl(marker.sessionEnv), letterId) === -1,
		JSON.stringify(beforeKill),
	);

	process.kill(marker.pid, "SIGKILL");
	await waitFor("the killed child to exit", () => (isAlive(marker.pid) ? undefined : true), run, 30_000);
	// The resumed child must not hold again; nothing waits for the killed process any more.
	releaseAgent(run.markers, CRASH_AGENT);
	const afterKill = inboxState(inbox);

	checks.check(
		"after the kill the note is still claimed and not recorded",
		claimedOnce(afterKill, letterId) && envelopeIndex(parseJsonl(marker.sessionEnv), letterId) === -1,
		JSON.stringify(afterKill),
	);

	const failed = await waitFor(
		"the parent to record the killed child's result",
		() => resultEntries(findParent(run).events)[0],
		run,
	);

	checks.record("the killed child's result", { details: failed.details ?? null, content: failed.content ?? null });
	await prompt(
		run,
		`Call subagent_resume once with sessionFile "${marker.sessionEnv}" and task "Do not call hold_step. Reply with one line: RESUMED.". Then end your turn.`,
	);

	const resumed = await waitFor(
		"the resumed child to start",
		() => readSessionMarkers(run.markers, CRASH_AGENT).find((candidate) => candidate.pid !== marker.pid),
		run,
	);

	await waitFor(
		"the resumed child's result in the parent",
		() => (resultEntries(findParent(run).events).length >= 2 ? true : undefined),
		run,
	);
	await waitFor("the resumed child to exit", () => (isAlive(resumed.pid) ? undefined : true), run, 60_000);
	await waitFor("the parent to settle", () => (isIdle(parentEvents(run)) ? true : undefined), run);
	const child = { marker: resumed, file: marker.sessionEnv, events: parseJsonl(marker.sessionEnv) };
	const copies = envelopeEntries(child.events).filter((entry) => entry.details?.letterId === letterId);
	const parent = findParent(run);

	const parentReceipts = toolResults(parent.events, "subagent_message").filter(
		({ entry }) => entry.message.details?.messageId === letterId,
	);

	const end = inboxState(inbox);
	const resumedEvents = readAgentEvents(run.markers, CRASH_AGENT).filter((event) => event.pid === resumed.pid);

	checks.check(
		"the resumed child uses the killed child's session file",
		resumed.sessionEnv === marker.sessionEnv,
		`${resumed.sessionEnv} (pid ${resumed.pid}, start reason ${resumed.reason})`,
	);
	checks.check(
		"the resumed child records the note exactly once",
		copies.length === 1 && copies[0]?.details?.relation === "parent" && copies[0]?.details?.kind === "note",
		`${copies.length} envelopes for ${letterId}`,
	);
	checks.check(
		"the resumed child's model saw the note",
		resumedEvents.some((event) => event.event === "context-envelope" && event.letterId === letterId),
	);
	checks.check(
		"the parent holds one accepted receipt for the note and no second one",
		parentReceipts.length === 1 && parentReceipts[0].entry.message.details?.verdict === "accepted",
		`${parentReceipts.length} subagent_message results for ${letterId}`,
	);
	checks.check(
		"the child's inbox ends clean",
		end.pending.length === 0 && end.claimed.length === 0 && !receiptExists(inbox, letterId),
		JSON.stringify({ ...end, receipt: receiptExists(inbox, letterId) }),
	);
	checks.record(
		"the resumed child's hold_step calls",
		resumedEvents.filter((event) => event.event === "tool-start" && event.tool === "hold_step").length,
	);

	return {
		parent,
		child,
		summary: {
			letterId,
			receipt: receiptLine,
			killedPid: marker.pid,
			resumedPid: resumed.pid,
			inbox: { beforeKill, afterKill, end },
			childTimeline: timeline(child.events),
			parentEvents: parentEvents(run),
			parentTimeline: timeline(parent.events),
		},
	};
}

const RUNNERS = {
	reload: scenarioReload,
	escape: scenarioEscape,
	"observe-wake": scenarioObserveWake,
	crash: scenarioCrash,
};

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
		closeTabsLabelled([`idle-${process.pid}`, IDLE_AGENT]);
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
		dropCopiedTheme(ctx);
		writeScenarioAgents(ctx);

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
