#!/usr/bin/env node
/**
 * Live validation matrix for tree messaging and observation (ADR 0006,
 * tickets 03, 04, 06, 07, 09 and 11), with `pi -p` processes. Each scenario
 * asserts from the parent and child session JSONL (letter ids, custom message
 * types, receipt verdicts and tool names; model-written text is kept as
 * evidence only) and from the fixture logs of `live-comms-matrix-common.mjs`.
 *
 * Scenarios (argument `<scenario>` runs its modes, `<scenario>:<on|off|sync>` one):
 *
 * Modes: on is messaging on with the durable turn (ticket 15, the default for
 * a `pi -p` parent): the parent launches async, holds its run while its
 * children run, and shows their letters as steers, so a child's receipt names
 * the parent's busy state (`working`, or its open tool and age) and the
 * envelope lands before that child's result. sync is messaging on with
 * `PI_SUBAGENT_DISABLE_DURABLE_TURN=1`: every launch is a sync wait, so a
 * child's receipt says the parent waits for its result and the envelope lands
 * after the launch result. off is `PI_SUBAGENT_DISABLE_MESSAGING=1`.
 *
 * - nested: a `pi -p` top level launches a background coordinator with
 *   `spawning`, which launches two children in one batch. One child sends a
 *   note to the coordinator and holds; the harness, as the top level, sends a
 *   note to the coordinator through the sender module. Both envelopes land in
 *   the coordinator's session (on: as steers before alpha's result; sync:
 *   after its sync wait). on, off, sync.
 * - mixed: a top level launches one sync and one async child in one batch and
 *   the async child gets a parent note mid-run. A `pi -p` parent sits in the
 *   batch wait and cannot call `subagent_message` then, so the harness sends
 *   the note with the parent's identity (harness-as-parent). on, off.
 * - standalone: a `session-mode: standalone` child and a `no-session` child
 *   each send a note to the top level and receive a parent note mid-run. The
 *   no-session child writes no transcript: its envelope is read from the
 *   fixture's context log, its receipt from the fixture's tool-result log,
 *   and its inbox is the one beside `PI_SUBAGENT_SESSION`. After the run the
 *   no-session child's session path and inbox are gone. With messaging off the
 *   note waits unclaimed while each child runs, and the standalone child's
 *   note still waits after it exits. on, off, sync.
 * - verifier: an `llm-as-a-verifier` run (2 real attempts, mock verifier,
 *   cancelled after the checks) launched in-process as the vf live test does.
 *   The attempts have no `subagent_message` tool and no inbox; a letter
 *   written straight into an attempt's inbox is dropped at intake with the
 *   receipt "verifier attempts receive no messages" and deleted; the
 *   parent's `subagent_message` refuses the run and `subagent_status` does
 *   not list it (both tools driven in-process, harness-as-parent). on only:
 *   with messaging off nothing about the run changes.
 * - rules: three children in one batch: `message-to: children` is refused by
 *   its own tool when it addresses its parent; `message-from: parent` accepts
 *   the parent's note; `message-from: children` drops it at intake. on only.
 * - flow: the harness launches a child as a background launch does and
 *   sends it nine notes in one task while it holds. Nothing counts letters per
 *   task, so all nine are accepted and recorded; from the fifth on, the
 *   in-flight check that the sender's tool runs before it writes
 *   (`inFlightRefusal`) refuses, because the earlier notes are still unread.
 *   The harness writes through the sender module, which does not run that
 *   check. on, off.
 * - observe: the harness launches a held child and calls the real
 *   `subagent_status` tool in-process: roster, status, steps and a
 *   transcript export. off is `PI_SUBAGENT_DISABLE_OBSERVATION=1`.
 *
 * Usage: PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] node scripts/test-e2e-live-comms-matrix.mjs [scenario[:mode]...]
 * PI_SUBAGENT_LIVE_EVIDENCE_DIR, when set, receives per scenario a summary.json,
 * the session files and the fixture logs, and a matrix.json for the whole run.
 * Run it with the PI_SUBAGENT_* variables of an enclosing subagent unset.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { getBaseSubagentEnvVars } from "../src/launch/prep.ts";
import { getSkillVisibilitySpec } from "../src/launch/skill-visibility.ts";
import { inFlightRefusal } from "../src/runtime/in-flight-letters.ts";
import { sendLetter } from "../src/runtime/message-sender.ts";
import { runningSubagents } from "../src/runtime/state.ts";
import { readChildStateSidecar } from "../src/session/child-state-sidecar.ts";
import { inboxPathForSession } from "../src/session/inbox.ts";
import { isVerifierAttemptSession } from "../src/session/verifier-attempt-marker.ts";
import { registerParentMessaging } from "../src/tools/parent-messaging.ts";
import { registerSubagentStatusTool } from "../src/tools/subagent-status-tool.ts";
import {
	AWAITED_RECEIPT_PREFIX,
	agentFrontmatter,
	batchedCalls,
	childExtensionSource,
	childToolNames,
	classifyHarnessChild,
	classifyPair,
	createChecks,
	EVIDENCE_ENV,
	envelopeEntries,
	envelopeIndex,
	extensionSource,
	findTopSession,
	holdResultIndex,
	inboxState,
	isFinalAnswer,
	killLeftovers,
	lastAssistantText,
	launchedChildren,
	namesHoldingTool,
	note,
	parentSender,
	prepareMatrixRoot,
	readActiveTools,
	readAgentEvents,
	readSessionMarkers,
	releaseAgent,
	releaseAll,
	resultText,
	saveEvidence,
	startProcess,
	SUBAGENT_MESSAGE,
	timeline,
	toolCallNames,
	toolResults,
	waitForExit,
	waitForHold,
	waitUntil,
} from "./live-comms-matrix-common.mjs";
import { buildRootPiEnv, listJsonlFiles, parseJsonl, setup, writeAgent } from "./live-test-common.mjs";
import { sleep } from "./live-test-poll.mjs";
import { GIT_ISOLATION_ENV } from "./live-worktree-fixture.mjs";

/** The `pi` every process of the matrix runs: PI_E2E_PI_BIN, else the `pi` on PATH. */
const piBin = process.env.PI_E2E_PI_BIN ?? "pi";

/** How long a scenario waits for a child to reach its hold: two model starts and a few turns. */
const HOLD_WAIT_MS = 4 * 60_000;

/** The run limit of one scenario's top-level process. */
const SCENARIO_LIMIT_MS = 9 * 60_000;

/** Let the open tool age past zero seconds, so a receipt names a tool with an age. */
const TOOL_AGE_MS = 2000;

/** Notes the flow scenario sends: more than any per-task count the transport ever had (8 per sender). */
const FLOW_NOTES = 9;

/** The unread letters one sender may have at one receiver before its tool refuses (ADR 0006, "Flow control"). */
const IN_FLIGHT_LETTERS = 4;

const SCENARIO_MODES = {
	nested: ["on", "off", "sync"],
	mixed: ["on", "off"],
	standalone: ["on", "off", "sync"],
	verifier: ["on"],
	rules: ["on"],
	flow: ["on", "off"],
	observe: ["on", "off"],
};

/** Every process this run started, so a failed scenario cannot leave one running. */
const registry = [];

const markerDirs = [];

/**
 * This harness acts as a top-level session in-process (the sender module, the
 * launch env, the parent tools), so the identity and lineage variables of an
 * enclosing subagent must not reach it: `ownInboxPath` would name the
 * enclosing session's inbox as this harness's own. The live-test switches stay.
 */
function dropInheritedIdentity(env) {
	const keep = /^PI_SUBAGENT_(LIVE_|KEEP_E2E_TMP$|ALLOW_)/;

	for (const key of Object.keys(env)) {
		if (
			(key.startsWith("PI_SUBAGENT_") && !keep.test(key)) ||
			["PI_DENY_TOOLS", "PI_ARTIFACT_PROJECT_ROOT", "PI_PACKAGE_DIR"].includes(key)
		) {
			delete env[key];
		}
	}
}

function token(prefix) {
	return `${prefix}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

function scenarioEnv(ctx, files, off, sync = false) {
	return {
		PI_SUBAGENT_LIVE_MARKERS: files.markers,
		PI_SUBAGENT_DISABLE_MESSAGING: off ? "1" : "",
		PI_SUBAGENT_DISABLE_DURABLE_TURN: sync ? "1" : "",
		PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
	};
}

/** A `pi -p` top-level session with this checkout's extension, in the scenario's work folder. */
function startTopLevel(ctx, files, prompt, off, sync = false) {
	const args = [
		"-p",
		"--model",
		ctx.model,
		"--no-extensions",
		"-e",
		extensionSource,
		"--session-dir",
		files.sessionDir,
		prompt,
	];

	return startProcess(registry, piBin, args, {
		cwd: files.workDir,
		env: buildRootPiEnv(ctx.configDir, process.env, scenarioEnv(ctx, files, off, sync)),
	});
}

/**
 * A `pi -p` child launched by the harness the way a background launch does
 * (the env from `getBaseSubagentEnvVars`, the child extension, auto-exit), with
 * the fixture; the harness is its parent and its parent session file is
 * `files.parentSession`.
 */
function startHarnessChild(ctx, files, child, off, extraEnv = {}) {
	const launchEnv = getBaseSubagentEnvVars(
		{
			agentDefs: null,
			denySet: new Set(),
			runtimePaths: { localAgentConfigDir: null },
			sessionFile: files.parentSession,
			skillLaunchPlan: { visibilitySpec: getSkillVisibilitySpec(undefined) },
		},
		{ agent: child.agent, name: child.name, title: child.name, task: child.task },
		() => "lineage-only",
	);

	const args = [
		"-p",
		"--session",
		child.sessionFile,
		"--no-extensions",
		"-e",
		files.fixture,
		"-e",
		childExtensionSource,
	];

	args.push("--model", ctx.model, child.task);

	return startProcess(registry, piBin, args, {
		cwd: files.workDir,
		env: buildRootPiEnv(ctx.configDir, process.env, {
			...launchEnv,
			...scenarioEnv(ctx, files, off),
			PI_SUBAGENT_AUTO_EXIT: "1",
			PI_SUBAGENT_SESSION: child.sessionFile,
			...extraEnv,
		}),
	});
}

function writeProbe(ctx, name, description, extra = {}) {
	writeAgent(
		ctx.agentsDir,
		name,
		agentFrontmatter(ctx, name, description, extra),
		"You are a probe in a live test. Follow the task exactly and do nothing else.",
	);
}

/** The top-level prompt: one `subagent` call with a `children` list, nothing else. */
function batchPrompt(marker, children) {
	const lines = [
		marker,
		`Call the subagent tool exactly once, with a children list of ${children.length} entries, one per subagent below. Copy each task verbatim.`,
		"",
	];

	for (const child of children) {
		lines.push(`- agent "${child.agent}", name "${child.name}", title "${child.title}", task:`, child.task, "");
	}

	lines.push(
		"Do not do any task yourself and call no other tool. When the results are in, reply with one line: TOP DONE.",
	);

	return lines.join("\n");
}

const MESSAGE_STEP = (code, role) =>
	`Call the subagent_message tool once with to "parent", kind "note" and message "Checkpoint ${code}: ${role} reached its midpoint."`;

function heldTask(firstStep) {
	return [
		"Complete your task autonomously.",
		"",
		...(firstStep ? [`1. ${firstStep} If you have no subagent_message tool, skip this step.`] : []),
		`${firstStep ? "2" : "1"}. Call the hold_step tool exactly once.`,
		`${firstStep ? "3" : "2"}. Reply with one line: FINISHED, then any code word your parent sent you in a message, or NO MESSAGE.`,
		"",
		"Your FINAL assistant message should summarize what you accomplished.",
	].join("\n");
}

/** The session entries of the first process of an agent, with its marker. */
function childSession(files, agent) {
	const marker = readSessionMarkers(files.markers, agent)[0];

	return { marker, file: marker?.sessionEnv, entries: marker ? parseJsonl(marker.sessionEnv) : [] };
}

/** The top-level session of a scenario: the one whose prompt carries the marker. */
function topSession(files, marker, children) {
	return findTopSession(
		existsSync(files.sessionDir) ? listJsonlFiles(files.sessionDir) : [],
		marker,
		children.map((child) => child.file),
	);
}

/**
 * The first `subagent_message` result of a child: from its session when the
 * model called the tool directly, else from the fixture's tool-result log
 * (a call inside a codemode script, or a `no-session` child).
 */
function messageResult(files, child) {
	const message = toolResults(child.entries, SUBAGENT_MESSAGE)[0]?.entry.message;

	if (message)
		return {
			isError: message.isError === true,
			details: message.details,
			text: resultText(message),
			source: "session",
		};

	const logged = readAgentEvents(files.markers, child.marker?.agent ?? "").find(
		(event) => event.event === "message-result",
	);

	return logged && { isError: logged.isError, details: logged.details, text: logged.text, source: "fixture log" };
}

/** The index of the `subagent` tool result that reports this agent's child. */
function launchResultIndex(entries, agent) {
	return (
		toolResults(entries, "subagent").find(({ entry }) => {
			const details = entry.message.details ?? {};
			const children = Array.isArray(details.children) ? details.children : [details];

			return children.some((child) => child.agent === agent);
		})?.index ?? -1
	);
}

/** The index of the `subagent_result` message that delivered an async child's result, or -1. */
function asyncResultIndex(entries, name) {
	return entries.findIndex(
		(entry) =>
			entry.type === "custom_message" && entry.customType === "subagent_result" && entry.details?.name === name,
	);
}

/**
 * Whether a receipt names a busy receiver that does not wait for the sender's
 * result: `working` or its open tool and age (README, "What the tool returns").
 * A durable-turn parent held for its children is busy this way.
 */
function namesBusyReceiver(receiptText, label) {
	const prefix = `Accepted by ${label} (`;

	return (
		receiptText?.startsWith(prefix) === true &&
		/^(working|running \S+ for (\d+m )?\d+s)\)/.test(receiptText.slice(prefix.length))
	);
}

/** Send a parent note to a held child and return the receipt; the harness writes with the child's recorded parent inbox. */
async function noteToHeldChild(files, held, label, body) {
	await sleep(TOOL_AGE_MS);

	return sendLetter(
		{ label, inbox: inboxPathForSession(held.marker.sessionEnv) },
		parentSender(held.marker.parentInbox, files.workDir),
		note(body),
	);
}

function letterIdOfFile(name) {
	return /(m-[0-9a-f]{8})\.json$/.exec(name)?.[1];
}

function checkTopExit(checks, run) {
	checks.check(
		"top level exited with code 0 within the run limit",
		!run.killedBy && run.exit?.code === 0,
		`code ${run.exit?.code} ${run.killedBy ?? ""}`,
	);
}

function pendingIds(inbox) {
	return inboxState(inbox).pending.map(letterIdOfFile);
}

/** (a) A nested background coordinator receives a child's note and the top level's note. */
async function scenarioNested(ctx, files, checks, off, sync) {
	const marker = token("NESTED");
	const alphaCode = token("ALPHA");
	const topCode = token("CRANE");
	const COORD = "comms-coordinator";
	const ALPHA = "comms-alpha";
	const BETA = "comms-beta";

	writeProbe(ctx, COORD, "Live probe that coordinates two subagents.", { spawning: `${ALPHA}, ${BETA}` });
	writeProbe(ctx, ALPHA, "Live probe that messages its parent and holds.");
	writeProbe(ctx, BETA, "Live probe that answers at once.");

	const coordinatorTask = [
		"Complete your task autonomously.",
		"",
		"1. Call the subagent tool exactly once, with a children list of two entries. Copy each task verbatim:",
		`   - agent "${ALPHA}", name "alpha-probe", title "Alpha probe", task: "${heldTask(MESSAGE_STEP(alphaCode, "alpha")).replaceAll("\n", " ")}"`,
		`   - agent "${BETA}", name "beta-probe", title "Beta probe", task: "Reply with one line: BETA FINISHED. Do not call any tool."`,
		"2. When the results are in, reply with one line per subagent result, then one line per message you received from a subagent or from your parent, each with its message id (m- and 8 hex digits). Call no other tool.",
		"",
		"Your FINAL assistant message should summarize what you accomplished.",
	].join("\n");

	const prompt = batchPrompt(marker, [
		{ agent: COORD, name: "coord-hub", title: "Nested coordinator", task: coordinatorTask },
	]);

	const run = startTopLevel(ctx, files, prompt, off, sync);
	const held = await waitForHold(files.markers, ALPHA, run, HOLD_WAIT_MS);
	const coordinator = readSessionMarkers(files.markers, COORD)[0];

	checks.check("alpha opened hold_step", held !== undefined);
	checks.check("the coordinator started", coordinator !== undefined);
	let receipt;

	if (held && coordinator) {
		await sleep(TOOL_AGE_MS);
		receipt = await sendLetter(
			{ label: "coord-hub", inbox: inboxPathForSession(coordinator.sessionEnv) },
			parentSender(coordinator.parentInbox, files.workDir),
			note(`Note from the top level: add the code word ${topCode} to your final line.`),
		);
	}

	releaseAll(files.markers);
	await waitForExit(run, SCENARIO_LIMIT_MS);
	const coord = childSession(files, COORD);
	const alpha = childSession(files, ALPHA);
	const beta = childSession(files, BETA);
	const top = topSession(files, marker, [coord, alpha, beta]);
	const alphaResult = messageResult(files, alpha);
	const coordInbox = coordinator ? inboxPathForSession(coordinator.sessionEnv) : "";

	checkTopExit(checks, run);
	checks.check("top-level session found", top.file !== undefined, top.file);
	checks.check(
		"coordinator, alpha and beta sessions found",
		coord.entries.length > 0 && alpha.entries.length > 0 && beta.entries.length > 0,
	);
	checks.check(
		"the coordinator's parent inbox is the top level's inbox",
		coordinator?.parentInbox === inboxPathForSession(top.file ?? ""),
		coordinator?.parentInbox,
	);
	checks.check(
		"alpha's parent inbox is the coordinator's inbox",
		alpha.marker?.parentInbox === coordInbox,
		alpha.marker?.parentInbox,
	);
	const coordLaunchAt = launchResultIndex(coord.entries, ALPHA);
	const alphaResultAt = sync ? coordLaunchAt : asyncResultIndex(coord.entries, "alpha-probe");

	if (sync) {
		checks.check("the coordinator received alpha's result as a tool result", coordLaunchAt >= 0, `#${coordLaunchAt}`);
	} else {
		checks.check(
			"the coordinator launched alpha async and received its result as a subagent_result message",
			coordLaunchAt >= 0 && alphaResultAt > coordLaunchAt,
			`launch #${coordLaunchAt}, result #${alphaResultAt}`,
		);
	}

	if (off) {
		checks.check(
			"alpha has no subagent_message tool",
			!readActiveTools(files.markers, ALPHA)?.active.includes(SUBAGENT_MESSAGE),
		);
		checks.check("alpha never called subagent_message", !toolCallNames(alpha.entries).includes(SUBAGENT_MESSAGE));
		checks.check("the top level's note is queued: no receiver claims it", receipt?.verdict === "queued", receipt?.text);
		checks.check("the coordinator records no envelope", envelopeEntries(coord.entries).length === 0);
		checks.check(
			"the note stays pending in the coordinator's inbox",
			pendingIds(coordInbox).includes(receipt?.messageId),
			JSON.stringify(inboxState(coordInbox)),
		);
	} else {
		const alphaLetter = alphaResult?.details?.messageId;
		const alphaAt = envelopeIndex(coord.entries, alphaLetter);
		const topAt = envelopeIndex(coord.entries, receipt?.messageId);

		checks.check("alpha's note was accepted", alphaResult?.details?.verdict === "accepted", alphaResult?.text);

		if (sync) {
			checks.check(
				"alpha's receipt says the coordinator waits for its result",
				alphaResult?.details?.text?.startsWith(AWAITED_RECEIPT_PREFIX) === true,
				alphaResult?.details?.text,
			);
		} else {
			checks.check(
				"alpha's receipt names the coordinator's held run as busy, not waiting for alpha",
				namesBusyReceiver(alphaResult?.details?.text, "parent"),
				alphaResult?.details?.text,
			);
		}

		checks.check(
			"the top level's note was accepted by the coordinator",
			receipt?.verdict === "accepted",
			receipt?.text,
		);

		if (sync) {
			checks.check(
				"the top level's receipt names the coordinator's open subagent call",
				/^Accepted by coord-hub \(running subagent for \d+s\)/.test(receipt?.text ?? ""),
				receipt?.text,
			);
		} else {
			checks.check(
				"the top level's receipt names the coordinator's held run as busy",
				namesBusyReceiver(receipt?.text, "coord-hub"),
				receipt?.text,
			);
		}

		checks.check(
			"the coordinator records alpha's envelope (relation child)",
			alphaAt >= 0 && coord.entries[alphaAt].details.relation === "child",
			alphaLetter,
		);
		checks.check(
			"the coordinator records the top level's envelope (relation parent)",
			topAt >= 0 && coord.entries[topAt].details.relation === "parent",
			receipt?.messageId,
		);

		if (sync) {
			checks.check(
				"both envelopes land after the coordinator's sync wait",
				coordLaunchAt >= 0 && alphaAt > coordLaunchAt && topAt > coordLaunchAt,
				`launch result #${coordLaunchAt}, alpha #${alphaAt}, top #${topAt}`,
			);
		} else {
			// Durable turn: a letter that arrives while the run is held is shown as a steer at once.
			checks.check(
				"both envelopes land as steers after the launch and before alpha's result",
				coordLaunchAt >= 0 &&
					alphaAt > coordLaunchAt &&
					topAt > coordLaunchAt &&
					alphaAt < alphaResultAt &&
					topAt < alphaResultAt,
				`launch #${coordLaunchAt}, alpha #${alphaAt}, top #${topAt}, alpha's result #${alphaResultAt}`,
			);
		}

		checks.check(
			"the coordinator's inbox is empty after the run",
			inboxState(coordInbox).pending.length === 0 && inboxState(coordInbox).claimed.length === 0,
			JSON.stringify(inboxState(coordInbox)),
		);
		checks.record(
			"coordinator final line names the top level's code word",
			lastAssistantText(coord.entries).includes(topCode),
		);
	}

	return {
		summary: {
			parentPattern:
				"pi -p top level; the harness sends the top level's note with the top level's identity, so the note's timing is fixed (the top level's model is not asked to send it)",
			receipts: { alpha: alphaResult?.details ?? null, topLevel: receipt ?? null },
			classification: {
				"top/coordinator": classifyPair(top.entries, childToolNames(files.markers, COORD), ["subagent"]),
				"coordinator/alpha": classifyPair(coord.entries, childToolNames(files.markers, ALPHA), [
					SUBAGENT_MESSAGE,
					"hold_step",
				]),
				"coordinator/beta": classifyPair(coord.entries, childToolNames(files.markers, BETA), []),
			},
			timelines: { top: timeline(top.entries), coordinator: timeline(coord.entries), alpha: timeline(alpha.entries) },
		},
		sessions: { top: top.file, coordinator: coord.file, alpha: alpha.file, beta: beta.file },
	};
}

/** (b) One sync and one async child in one batch; the async child gets a parent note mid-run. */
async function scenarioMixed(ctx, files, checks, off) {
	const marker = token("MIXED");
	const code = token("HERON");
	const SYNC = "comms-sync";
	const ASYNC = "comms-async";

	writeProbe(ctx, SYNC, "Live probe launched sync.", { async: "false" });
	writeProbe(ctx, ASYNC, "Live probe launched async that holds.", { async: "true" });

	const prompt = batchPrompt(marker, [
		{
			agent: SYNC,
			name: "sync-probe",
			title: "Sync probe",
			task: "Reply with one line: SYNC FINISHED. Do not call any tool.",
		},
		{ agent: ASYNC, name: "async-probe", title: "Async probe", task: heldTask(undefined) },
	]);

	const run = startTopLevel(ctx, files, prompt, off);
	const held = await waitForHold(files.markers, ASYNC, run, HOLD_WAIT_MS);

	checks.check("the async child opened hold_step", held !== undefined);

	const receipt =
		held &&
		(await noteToHeldChild(
			files,
			held,
			"async-probe",
			`Change of plan: add the code word ${code} to your final line.`,
		));

	releaseAll(files.markers);
	await waitForExit(run, SCENARIO_LIMIT_MS);
	const sync = childSession(files, SYNC);
	const asyncChild = childSession(files, ASYNC);
	const top = topSession(files, marker, [sync, asyncChild]);
	const children = launchedChildren(top.entries);
	const inbox = held ? inboxPathForSession(held.marker.sessionEnv) : "";
	const batch = batchedCalls(top.entries, "subagent");
	const oneCall = toolCallNames(top.entries).filter((name) => name === "subagent").length === 1 && children.length >= 2;

	checkTopExit(checks, run);
	checks.check("top-level session found", top.file !== undefined, top.file);
	checks.check("both children were launched in one batch", oneCall || batch.length > 0, `${children.length} children`);
	checks.check(
		"the top level received both results as completed tool results",
		[SYNC, ASYNC].every((agent) => children.some((child) => child.agent === agent && child.status === "completed")),
		JSON.stringify(children.map((child) => ({ agent: child.agent, status: child.status }))),
	);

	if (off) {
		checks.check("the note is queued: no receiver claims it", receipt?.verdict === "queued", receipt?.text);
		checks.check("the async child records no envelope", envelopeEntries(asyncChild.entries).length === 0);
		checks.check(
			"the note stays pending in the async child's inbox",
			pendingIds(inbox).includes(receipt?.messageId),
			JSON.stringify(inboxState(inbox)),
		);
	} else {
		const at = envelopeIndex(asyncChild.entries, receipt?.messageId);
		const holdAt = holdResultIndex(asyncChild.entries, files.markers, ASYNC);
		const finalAt = asyncChild.entries.findLastIndex(isFinalAnswer);

		checks.check("the note was accepted", receipt?.verdict === "accepted", receipt?.text);
		checks.check(
			"the receipt names the open tool that holds hold_step",
			namesHoldingTool(receipt?.text, "async-probe", held?.hold),
			receipt?.text,
		);
		checks.check(
			"the async child records the envelope (relation parent)",
			at >= 0 && asyncChild.entries[at].details.relation === "parent",
			receipt?.messageId,
		);
		checks.check(
			"the envelope lands after hold_step and before the final answer",
			holdAt >= 0 && holdAt < at && at < finalAt,
			`hold #${holdAt}, envelope #${at}, final #${finalAt}`,
		);
		checks.check(
			"the async child's inbox is empty after the run",
			inboxState(inbox).pending.length === 0 && inboxState(inbox).claimed.length === 0,
			JSON.stringify(inboxState(inbox)),
		);
		checks.record("async child's final line names the code word", lastAssistantText(asyncChild.entries).includes(code));
	}

	return {
		summary: {
			parentPattern:
				"harness-as-parent: the pi -p parent waits for the whole batch (sync barrier), so the harness sends the parent's note with the parent's identity",
			receipt: receipt ?? null,
			launched: children.map((child) => ({ agent: child.agent, status: child.status, async: child.async })),
			classification: {
				"top/sync": classifyPair(top.entries, childToolNames(files.markers, SYNC), []),
				"top/async": classifyPair(top.entries, childToolNames(files.markers, ASYNC), ["hold_step"]),
			},
			timelines: { top: timeline(top.entries), async: timeline(asyncChild.entries) },
		},
		sessions: { top: top.file, sync: sync.file, async: asyncChild.file },
	};
}

/** (c) A standalone child and a no-session child each send a note up and get a parent note mid-run. */
async function scenarioStandalone(ctx, files, checks, off, sync) {
	const marker = token("SOLO");

	const roles = [
		{
			agent: "comms-standalone",
			name: "standalone-probe",
			extra: { "session-mode": "standalone" },
			code: token("PLOVER"),
			parentCode: token("SNIPE"),
		},
		{
			agent: "comms-nosession",
			name: "nosession-probe",
			extra: { "no-session": "true" },
			code: token("TERN"),
			parentCode: token("AVOCET"),
		},
	];

	for (const role of roles) writeProbe(ctx, role.agent, "Live probe that messages its parent and holds.", role.extra);

	const prompt = batchPrompt(
		marker,
		roles.map((role) => ({
			agent: role.agent,
			name: role.name,
			title: role.name,
			task: heldTask(MESSAGE_STEP(role.code, role.name)),
		})),
	);

	const run = startTopLevel(ctx, files, prompt, off, sync);

	const served = await Promise.all(
		roles.map(async (role) => {
			const held = await waitForHold(files.markers, role.agent, run, HOLD_WAIT_MS);
			const inbox = held ? inboxPathForSession(held.marker.sessionEnv) : "";
			const inboxDuringRun = held ? inboxState(inbox) : undefined;

			const receipt =
				held &&
				(await noteToHeldChild(
					files,
					held,
					role.name,
					`Change of plan: add the code word ${role.parentCode} to your final line.`,
				));

			// The inbox while the child still holds: with messaging off, the note waits there unclaimed.
			const inboxAfterNote = held ? inboxState(inbox) : undefined;

			releaseAgent(files.markers, role.agent);

			return { role, held, inbox, inboxDuringRun, inboxAfterNote, receipt };
		}),
	);

	await waitForExit(run, SCENARIO_LIMIT_MS);
	const sessions = Object.fromEntries(roles.map((role) => [role.agent, childSession(files, role.agent)]));
	const top = topSession(files, marker, Object.values(sessions));
	const topInbox = inboxPathForSession(top.file ?? "");

	checkTopExit(checks, run);
	checks.check("top-level session found", top.file !== undefined, top.file);
	const classification = {};
	const receipts = {};

	for (const { role, held, inbox, inboxDuringRun, inboxAfterNote, receipt } of served) {
		const child = sessions[role.agent];
		const events = readAgentEvents(files.markers, role.agent);
		const contextIds = events.filter((event) => event.event === "context-envelope");
		const ownResult = events.find((event) => event.event === "message-result");
		const label = role.name;

		receipts[label] = { fromParent: receipt ?? null, toParent: ownResult ?? null };
		checks.check(`${label} opened hold_step`, held !== undefined);
		checks.check(
			`${label}: its parent inbox is the top level's inbox`,
			held?.marker.parentInbox === topInbox,
			held?.marker.parentInbox,
		);
		classification[`top/${label}`] = classifyPair(top.entries, childToolNames(files.markers, role.agent), [
			SUBAGENT_MESSAGE,
			"hold_step",
		]);

		if (role.agent === "comms-standalone") {
			checks.check(
				"standalone child has no parent session link",
				!held?.marker.parentSession,
				held?.marker.parentSession,
			);
		} else {
			checks.check(
				"no-session child runs without a session file",
				held?.marker.sessionFile === null,
				held?.marker.sessionFile,
			);

			// With messaging off no receiver creates the inbox; the harness's letter does.
			if (!off)
				checks.check(
					"no-session child's receiver created its inbox beside PI_SUBAGENT_SESSION",
					inbox === `${held?.marker.sessionEnv}.inbox` && inboxDuringRun?.exists === true,
					inbox,
				);
			// ADR 0006, "Session without a file": nothing can resume a no-session child, so its letters do not outlive
			// it. The child removes its inbox when it quits; the parent's cleanup removes what is left with the
			// temporary session path, also with messaging off.
			checks.check(
				"no-session child's temporary session path is gone after the run",
				held !== undefined && !existsSync(held.marker.sessionEnv),
				held?.marker.sessionEnv,
			);
			checks.check(
				"no-session child's inbox is gone after the run, with every letter in it",
				held !== undefined && !inboxState(inbox).exists,
				JSON.stringify(inboxState(inbox)),
			);
		}

		if (off) {
			checks.check(
				`${label} has no subagent_message tool`,
				!readActiveTools(files.markers, role.agent)?.active.includes(SUBAGENT_MESSAGE),
			);
			checks.check(`${label}: the parent note is queued`, receipt?.verdict === "queued", receipt?.text);
			checks.check(`${label}: no envelope reached the model`, contextIds.length === 0);
			checks.check(
				`${label}: the note stays pending and unclaimed while the child runs`,
				inboxAfterNote?.pending.map(letterIdOfFile).includes(receipt?.messageId) === true &&
					inboxAfterNote.claimed.length === 0,
				JSON.stringify(inboxAfterNote),
			);

			// A persisted child keeps its inbox for a resume, so the note still waits after the child exits.
			if (role.agent === "comms-standalone") {
				checks.check(
					`${label}: the note stays pending after the child exits`,
					pendingIds(inbox).includes(receipt?.messageId),
					JSON.stringify(inboxState(inbox)),
				);
			}

			continue;
		}

		const toParentId = ownResult?.details?.messageId;
		const topAt = envelopeIndex(top.entries, toParentId);
		const launchAt = launchResultIndex(top.entries, role.agent);

		checks.check(`${label}: the parent note was accepted`, receipt?.verdict === "accepted", receipt?.text);
		checks.check(
			`${label}: the receipt names the open tool that holds hold_step`,
			namesHoldingTool(receipt?.text, label, held?.hold),
			receipt?.text,
		);
		checks.check(
			`${label}: the parent note reached the model (relation parent)`,
			contextIds.some((event) => event.letterId === receipt?.messageId && event.relation === "parent"),
			JSON.stringify(contextIds),
		);

		if (sync) {
			checks.check(
				`${label}: its note to the parent was accepted, parent waits for its result`,
				ownResult?.details?.verdict === "accepted" &&
					ownResult.details.text?.startsWith(AWAITED_RECEIPT_PREFIX) === true,
				ownResult?.text,
			);
			checks.check(
				`${label}: the top level records its envelope (relation child) after the sync wait`,
				topAt >= 0 && top.entries[topAt].details.relation === "child" && topAt > launchAt && launchAt >= 0,
				`launch #${launchAt}, envelope #${topAt}`,
			);
		} else {
			const resultAt = asyncResultIndex(top.entries, label);

			checks.check(
				`${label}: its note to the parent was accepted, the parent's held run is busy`,
				ownResult?.details?.verdict === "accepted" && namesBusyReceiver(ownResult.details.text, "parent"),
				ownResult?.text,
			);
			checks.check(
				`${label}: the top level records its envelope (relation child) after the launch, before its result`,
				topAt >= 0 &&
					top.entries[topAt].details.relation === "child" &&
					launchAt >= 0 &&
					topAt > launchAt &&
					topAt < resultAt,
				`launch #${launchAt}, envelope #${topAt}, result #${resultAt}`,
			);
		}

		if (role.agent === "comms-standalone") {
			const at = envelopeIndex(child.entries, receipt?.messageId);

			checks.check(
				"standalone: the session records the parent envelope",
				at >= 0 && child.entries[at].details.relation === "parent",
				receipt?.messageId,
			);
			const direct = toolResults(child.entries, SUBAGENT_MESSAGE)[0];

			// A call inside a codemode script leaves only the script's result in the session.
			if (direct)
				checks.check(
					"standalone: the session records its own receipt",
					direct.entry.message.details?.messageId === toParentId,
				);
			else
				checks.record(
					"standalone: subagent_message ran inside codemode, so the session holds only the script's result",
					true,
				);
		}
	}

	return {
		summary: {
			parentPattern: "pi -p top level; the harness sends each parent note with the top level's identity",
			receipts,
			classification,
			timelines: { top: timeline(top.entries) },
		},
		sessions: {
			top: top.file,
			...Object.fromEntries(Object.entries(sessions).map(([agent, child]) => [agent, child.file])),
		},
	};
}

/** A stand-in for Pi's extension API: it keeps the registered tools, so the harness can call them. */
function fakePi() {
	const tools = new Map();

	return { tools, api: { on() {}, registerTool: (tool) => tools.set(tool.name, tool), sendMessage() {} } };
}

function harnessCtx(cwd, sessionFile) {
	return {
		cwd,
		sessionManager: {
			getSessionId: () => "comms-matrix-observer",
			getSessionFile: () => sessionFile,
			getEntries: () => [],
		},
	};
}

async function callTool(tool, params, ctx) {
	try {
		const result = await tool.execute("matrix-call", params, undefined, undefined, ctx);

		return { isError: result.isError === true, text: resultText(result), details: result.details };
	} catch (error) {
		return { isError: true, thrown: true, text: error instanceof Error ? error.message : String(error) };
	}
}

/** The top-level environment for in-process tools: no inherited child identity. */
function topLevelEnv(ctx, extra = {}) {
	return buildRootPiEnv(ctx.configDir, process.env, extra);
}

/** Run `body` with process.env replaced by `env`; the previous env comes back afterwards. */
async function withProcessEnv(env, body) {
	const saved = { ...process.env };

	for (const key of Object.keys(process.env)) delete process.env[key];
	Object.assign(process.env, env);

	try {
		return await body();
	} finally {
		for (const key of Object.keys(process.env)) delete process.env[key];
		Object.assign(process.env, saved);
	}
}

/** (d) Verifier attempts: no tool, no receiver, refused by the parent's tool, absent from subagent_status. */
async function scenarioVerifier(ctx, files, checks) {
	const { spawnSync } = await import("node:child_process");
	const repo = join(files.workDir, "repo");
	const VF = "comms-vf";

	const git = (...args) => {
		const result = spawnSync("git", args, {
			cwd: repo,
			encoding: "utf8",
			env: { ...process.env, ...GIT_ISOLATION_ENV },
		});

		if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
	};

	mkdirSync(join(repo, ".pi", "agents", "verifiers"), { recursive: true });
	writeFileSync(join(repo, "README.md"), "# verifier fixture\n");
	writeFileSync(
		join(repo, ".pi", "agents", `${VF}.md`),
		[
			"---",
			"description: Live probe for verifier attempts",
			`model: ${ctx.model}`,
			"llm-as-a-verifier: true",
			"llm-as-a-verifier-candidates: 2",
			"---",
			"You are a probe in a live test. Follow the task exactly and do nothing else.",
			"",
		].join("\n"),
	);
	// The mock verifier ranks the attempts; the profile only has to load (the vf unit tests use the same pair).
	// No provider call can happen on this path: PI_SUBAGENT_VF_MOCK_VERIFIER below is a JSON object, which the
	// launch freezes into the run request (resolveFrozenVerifier in src/vf/run/launch.ts), and the verifier runner
	// (src/vf/verifier/runner.py) then replaces the library's create_client with its mock for both the capability
	// probe and the tournament and skips the credential check. The model and key here are placeholders, and the key
	// is fake, so a real call could not authenticate either.
	writeFileSync(
		join(repo, ".pi", "agents", "verifiers", "default.md"),
		"---\nmodel: deepseek/deepseek-v4-flash\nenv: |\n  DEEPSEEK_API_KEY=test-verifier-key\n---\n",
	);
	git("init", "-q", "-b", "main");
	git("config", "user.email", "comms-matrix@localhost");
	git("config", "user.name", "Comms Matrix");
	git("add", "-A");
	git("commit", "-q", "-m", "fixture");

	const env = topLevelEnv(ctx, {
		...scenarioEnv(ctx, files, false),
		PI_SUBAGENT_WORKTREE_DIR: join(files.workDir, "worktrees"),
		// The vf launch defaults to re-running this process's own entry point as the attempt command.
		// Quoted for parseCommandWords (src/launch/child-command.ts), so a path with spaces stays one word.
		PI_SUBAGENT_PI_COMMAND: `"${piBin.replaceAll(/["\\]/g, "\\$&")}"`,
		// The attempt worktrees and the attempts' own git calls run without the user's or the system's git config.
		...GIT_ISOLATION_ENV,
		PI_SUBAGENT_VF_MOCK_VERIFIER: JSON.stringify({ goodMarker: "VF-GOOD", midMarker: "VF-MID" }),
	});

	const parentSessionFile = join(files.sessionDir, "vf-parent.jsonl");

	return withProcessEnv(env, async () => {
		const { launchVerifiedFanOut } = await import("../src/vf/run/launch.ts");
		const { loadAgentDefaults } = await import("../src/agents/definitions.ts");
		const { resolveSubagentCwd } = await import("../src/launch/runtime-paths.ts");
		const { cancelVerifiedRun } = await import("../src/vf/run/client.ts");

		const launchCtx = {
			cwd: repo,
			sessionManager: {
				getSessionFile: () => parentSessionFile,
				getSessionId: () => "comms-matrix-vf",
				getLeafId: () => null,
			},
		};

		const agentDefs = loadAgentDefaults(VF, undefined, repo, resolveSubagentCwd);
		const task = "Call the hold_step tool exactly once. Then reply with one line: ATTEMPT FINISHED.";

		const { running, runDir } = await launchVerifiedFanOut(
			{ name: "vf-probe", title: "VF probe", task, agent: VF },
			agentDefs,
			launchCtx,
		);

		const attempts = [];

		try {
			const first = await waitForHold(files.markers, VF, undefined, HOLD_WAIT_MS);

			checks.check("an attempt opened hold_step", first !== undefined);
			// The second attempt starts at about the same time; give it a short grace.
			await waitUntil(
				() =>
					readAgentEvents(files.markers, VF).filter((event) => event.event === "hold-start").length >= 2
						? true
						: undefined,
				undefined,
				60_000,
			);

			const held = new Set(
				readAgentEvents(files.markers, VF)
					.filter((event) => event.event === "hold-start")
					.map((event) => event.pid),
			);

			for (const marker of readSessionMarkers(files.markers, VF).filter((candidate) => held.has(candidate.pid))) {
				const inbox = inboxPathForSession(marker.sessionEnv);
				const before = inboxState(inbox);
				const tools = readActiveTools(files.markers, VF, marker.pid);

				// Each attempt is checked on its own, one letter at a time.
				// oxlint-disable-next-line no-await-in-loop
				const receipt = await sendLetter(
					{ label: marker.name || "attempt", inbox },
					parentSender(marker.parentInbox ?? "", files.workDir),
					note("Matrix probe: an attempt must not take this letter."),
				);

				const after = inboxState(inbox);

				attempts.push({
					pid: marker.pid,
					sessionFile: marker.sessionEnv,
					inboxBefore: before,
					inboxAfter: after,
					receipt,
					tools: tools?.active ?? null,
				});
				checks.check(
					`attempt ${marker.pid} is marked as a verifier attempt`,
					isVerifierAttemptSession(marker.sessionEnv),
				);
				checks.check(
					`attempt ${marker.pid} has no subagent_message tool`,
					tools !== undefined && !tools.active.includes(SUBAGENT_MESSAGE),
					JSON.stringify(tools?.active),
				);
				checks.check(`attempt ${marker.pid} has no inbox before a letter arrives`, !before.exists);
				// ADR 0006, "Delivery by receiver state": an attempt refuses letters at intake.
				checks.check(
					`attempt ${marker.pid} drops the letter at intake, naming the rule`,
					receipt.verdict === "dropped" &&
						receipt.text === `Dropped by ${marker.name || "attempt"}: verifier attempts receive no messages.`,
					receipt.text,
				);
				checks.check(
					`attempt ${marker.pid} keeps no copy of the dropped letter`,
					after.pending.length === 0 && after.claimed.length === 0,
					JSON.stringify(after),
				);
			}

			checks.check("both attempts were checked", attempts.length === 2, `${attempts.length} attempts`);
			runningSubagents.set(running.id, running);
			const messaging = fakePi();
			const status = fakePi();
			const toolCtx = harnessCtx(files.workDir, parentSessionFile);

			registerParentMessaging(messaging.api, () => true, env);
			registerSubagentStatusTool(status.api, () => true, env);

			const refusal = await callTool(
				messaging.tools.get(SUBAGENT_MESSAGE),
				{ to: running.name, message: "Matrix probe." },
				toolCtx,
			);

			const roster = await callTool(status.tools.get("subagent_status"), {}, toolCtx);
			const direct = await callTool(status.tools.get("subagent_status"), { who: running.name }, toolCtx);

			checks.check(
				"the parent's subagent_message refuses the verifier run",
				refusal.isError &&
					refusal.text ===
						`Refused: ${running.name} (${running.id}) is part of an llm-as-a-verifier run; its attempts stay independent and take no messages.`,
				refusal.text,
			);
			checks.check(
				"subagent_status lists no running child",
				!roster.isError && roster.text.split("\n").includes("No running children."),
				roster.text,
			);
			checks.check("subagent_status refuses the run by name", direct.isError, direct.text);

			for (const attempt of attempts) {
				attempt.envelopes = envelopeEntries(parseJsonl(attempt.sessionFile)).length;
				checks.check(`attempt ${attempt.pid} session records no envelope`, attempt.envelopes === 0);
			}

			return {
				summary: {
					parentPattern:
						"harness-as-parent: the vf run is launched in-process (launchVerifiedFanOut, as test-e2e-live-verified-fanout.mjs does) and the parent tools are called in-process",
					runId: running.id,
					runDir,
					attempts,
					parentTools: { refusal, roster, direct },
				},
				sessions: Object.fromEntries(attempts.map((attempt, index) => [`attempt-${index + 1}`, attempt.sessionFile])),
			};
		} finally {
			runningSubagents.delete(running.id);
			releaseAll(files.markers);
			await cancelVerifiedRun(runDir).catch((error) => console.log(`  cancel failed: ${error}`));
			await Promise.race([running.completionPromise, sleep(120_000)]);
		}
	});
}

/** (e) Rules: message-to refuses at the sender; message-from accepts or drops at intake. */
async function scenarioRules(ctx, files, checks) {
	const marker = token("RULES");
	const SENDER = "comms-rules-sender";
	const OPEN = "comms-rules-open";
	const CLOSED = "comms-rules-closed";

	writeProbe(ctx, SENDER, "Live probe whose message-to excludes its parent.", { "message-to": "children" });
	writeProbe(ctx, OPEN, "Live probe that accepts its parent.", { "message-from": "parent" });
	writeProbe(ctx, CLOSED, "Live probe that accepts only its children.", { "message-from": "children" });

	const senderTask = [
		"Complete your task autonomously.",
		"",
		`1. Call the subagent_message tool once with to "parent", kind "note" and message "Rules probe ${token("KITE")}".`,
		"2. Reply with one line: SENDER FINISHED. Call no other tool.",
	].join("\n");

	const prompt = batchPrompt(marker, [
		{ agent: SENDER, name: "rules-sender", title: "Rules sender", task: senderTask },
		{ agent: OPEN, name: "rules-open", title: "Rules open", task: heldTask(undefined) },
		{ agent: CLOSED, name: "rules-closed", title: "Rules closed", task: heldTask(undefined) },
	]);

	const run = startTopLevel(ctx, files, prompt, false);

	const served = Object.fromEntries(
		await Promise.all(
			[OPEN, CLOSED].map(async (agent) => {
				const held = await waitForHold(files.markers, agent, run, HOLD_WAIT_MS);
				const label = agent === OPEN ? "rules-open" : "rules-closed";
				const receipt = held && (await noteToHeldChild(files, held, label, "Rules probe: a note from your parent."));

				releaseAgent(files.markers, agent);

				return [agent, { held, receipt, label }];
			}),
		),
	);

	await waitForExit(run, SCENARIO_LIMIT_MS);
	const sender = childSession(files, SENDER);
	const open = childSession(files, OPEN);
	const closed = childSession(files, CLOSED);
	const top = topSession(files, marker, [sender, open, closed]);
	const senderResult = messageResult(files, sender);
	const openReceipt = served[OPEN].receipt;
	const closedReceipt = served[CLOSED].receipt;
	const closedInbox = closed.marker ? inboxPathForSession(closed.marker.sessionEnv) : "";

	checkTopExit(checks, run);
	checks.check("top-level session found", top.file !== undefined, top.file);
	checks.check(
		"the sender has the tool (it may reach its children)",
		readActiveTools(files.markers, SENDER)?.active.includes(SUBAGENT_MESSAGE) === true,
	);
	checks.check(
		"the sender's own message-to refuses its parent",
		senderResult?.isError === true &&
			senderResult.text === "Refused: your message-to rule (children) does not allow parent.",
		senderResult?.text,
	);
	checks.check(
		"the top level records no envelope from the sender",
		!envelopeEntries(top.entries).some((entry) => entry.details?.from?.agent === SENDER),
	);
	checks.check(
		"message-from: parent accepts the parent's note",
		openReceipt?.verdict === "accepted",
		openReceipt?.text,
	);
	checks.check(
		"rules-open records the envelope (relation parent)",
		(() => {
			const at = envelopeIndex(open.entries, openReceipt?.messageId);

			return at >= 0 && open.entries[at].details.relation === "parent";
		})(),
		openReceipt?.messageId,
	);
	checks.check(
		"message-from: children drops the parent's note at intake",
		closedReceipt?.verdict === "dropped" &&
			closedReceipt.text === "Dropped by rules-closed: its message-from rule (children) does not allow its parent.",
		closedReceipt?.text,
	);
	checks.check("rules-closed records no envelope", envelopeEntries(closed.entries).length === 0);
	checks.check(
		"rules-closed keeps no dropped letter",
		inboxState(closedInbox).pending.length === 0 && inboxState(closedInbox).claimed.length === 0,
		JSON.stringify(inboxState(closedInbox)),
	);

	return {
		summary: {
			parentPattern: "pi -p top level; the harness sends the parent notes with the top level's identity",
			senderResult: senderResult ?? null,
			receipts: { open: openReceipt ?? null, closed: closedReceipt ?? null },
			classification: {
				"top/sender": classifyPair(top.entries, childToolNames(files.markers, SENDER), [SUBAGENT_MESSAGE]),
				"top/open": classifyPair(top.entries, childToolNames(files.markers, OPEN), ["hold_step"]),
				"top/closed": classifyPair(top.entries, childToolNames(files.markers, CLOSED), ["hold_step"]),
			},
			timelines: { top: timeline(top.entries), sender: timeline(sender.entries) },
		},
		sessions: { top: top.file, sender: sender.file, open: open.file, closed: closed.file },
	};
}

/** (f) Nine notes to one held child in one task: all accepted and recorded; the sender's tool refuses past four unread. */
async function scenarioFlow(ctx, files, checks, off) {
	const AGENT = "comms-flow";
	const sessionFile = join(files.sessionDir, "flow-child.jsonl");

	const task = [
		"Complete your task autonomously.",
		"",
		"Call the hold_step tool exactly once. When it returns, reply at once with one line: FINISHED, then how many messages from your parent you received. Do not wait for more messages and call no other tool.",
	].join("\n");

	const run = startHarnessChild(ctx, files, { agent: AGENT, name: "flow-probe", task, sessionFile }, off);
	const held = await waitForHold(files.markers, AGENT, run, HOLD_WAIT_MS);

	checks.check("the child opened hold_step", held !== undefined);
	const recipient = { label: "flow-probe", inbox: inboxPathForSession(sessionFile) };
	const receipts = [];
	const refusals = [];

	if (held) {
		const sender = parentSender(held.marker.parentInbox, files.workDir);

		for (let index = 1; index <= FLOW_NOTES; index += 1) {
			// What the sender's tool would answer before writing this note; the sender module writes it anyway.
			refusals.push(inFlightRefusal(recipient, "child", note(""), sender.inbox) ?? null);
			// One sender, one receiver: each note waits for its receipt before the next.
			// oxlint-disable-next-line no-await-in-loop
			const receipt = await sendLetter(recipient, sender, note(`Flow probe note #${index}. No action needed.`));

			receipts.push(receipt);
		}
	}

	releaseAll(files.markers);
	await waitForExit(run, SCENARIO_LIMIT_MS);
	const entries = parseJsonl(sessionFile);
	const inbox = inboxPathForSession(sessionFile);

	checks.check(
		"the child exited with code 0",
		!run.killedBy && run.exit?.code === 0,
		`code ${run.exit?.code} ${run.killedBy ?? ""}`,
	);
	checks.check("nine notes were sent", receipts.length === FLOW_NOTES);
	// Unread is pending, or claimed and not yet recorded: while the child holds, every earlier note is unread.
	checks.check(
		"the sender's tool would send notes 1 to 4 and refuse the rest, naming the unread count",
		refusals.length === FLOW_NOTES &&
			refusals.every((refusal, index) =>
				index < IN_FLIGHT_LETTERS
					? refusal === null
					: refusal?.startsWith(`Refused: flow-probe has not read your last ${index} messages; `) === true,
			),
		JSON.stringify(refusals.map((refusal) => refusal?.slice(0, 60) ?? null)),
	);

	if (off) {
		checks.check(
			"every note is queued",
			receipts.every((receipt) => receipt.verdict === "queued"),
		);
		checks.check("the session records no envelope", envelopeEntries(entries).length === 0);
		checks.check(
			"all nine notes stay pending",
			inboxState(inbox).pending.length === FLOW_NOTES,
			JSON.stringify(inboxState(inbox)),
		);
	} else {
		const recorded = envelopeEntries(entries).map((entry) => entry.details.letterId);

		checks.check(
			"all nine notes are accepted: nothing counts per task",
			receipts.every((receipt) => receipt.verdict === "accepted"),
			receipts.map((receipt) => receipt.verdict).join(","),
		);
		checks.check(
			"the session records exactly the nine letters",
			JSON.stringify(recorded.toSorted()) === JSON.stringify(receipts.map((receipt) => receipt.messageId).toSorted()),
			JSON.stringify(recorded),
		);
		checks.check(
			"the inbox is empty after the run",
			inboxState(inbox).pending.length === 0 && inboxState(inbox).claimed.length === 0,
			JSON.stringify(inboxState(inbox)),
		);
		checks.check("no task budget file is written for letters", !existsSync(`${sessionFile}.task-budget`));
	}

	return {
		summary: {
			parentPattern:
				"harness-as-parent: the harness launches the child as a background launch does and sends the notes",
			receipts,
			refusals,
			classification: {
				"harness/flow-probe": classifyHarnessChild(childToolNames(files.markers, AGENT), ["hold_step"]),
			},
			timeline: timeline(entries),
		},
		sessions: { child: sessionFile },
	};
}

/** (g) subagent_status roster, status, steps and transcript export against a held `pi -p` child. */
async function scenarioObserve(ctx, files, checks, off) {
	const AGENT = "comms-observed";
	const sessionFile = join(files.sessionDir, "observed-child.jsonl");

	const task =
		"Complete your task autonomously.\n\nCall the hold_step tool exactly once. When it returns, reply with one line: DONE.";

	const extraEnv = { PI_SUBAGENT_DISABLE_OBSERVATION: off ? "1" : "" };

	const run = startHarnessChild(
		ctx,
		files,
		{ agent: AGENT, name: "observed-probe", task, sessionFile },
		false,
		extraEnv,
	);

	const held = await waitForHold(files.markers, AGENT, run, HOLD_WAIT_MS);

	checks.check("the child opened hold_step", held !== undefined);
	// One state-file write interval, so the started call has landed.
	await sleep(1200);
	const status = fakePi();
	const env = topLevelEnv(ctx, { ...extraEnv, PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts") });

	const observed = {
		id: "comms-observed-1",
		name: "observed-probe",
		agent: AGENT,
		mode: "background",
		startTime: run.startedAt,
		sessionFile,
	};

	const views = {};
	let exportFile;

	registerSubagentStatusTool(status.api, () => true, env);
	const tool = status.tools.get("subagent_status");

	if (tool && held) {
		runningSubagents.set(observed.id, observed);

		try {
			await withProcessEnv(env, async () => {
				const toolCtx = harnessCtx(files.workDir, undefined);

				views.roster = await callTool(tool, {}, toolCtx);
				views.status = await callTool(tool, { who: "observed-probe" }, toolCtx);
				views.steps = await callTool(tool, { who: "observed-probe", detail: "steps" }, toolCtx);
				views.transcript = await callTool(tool, { who: "observed-probe", detail: "transcript" }, toolCtx);
			});
		} finally {
			runningSubagents.delete(observed.id);
		}

		const path = /transcript exported to (\S+)$/m.exec(views.transcript.text)?.[1];

		if (path && existsSync(path)) {
			const lines = readFileSync(path, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line));

			exportFile = { path, header: lines[0], records: lines.slice(1) };
		}
	}

	const stateDuringRun = readChildStateSidecar(sessionFile);
	releaseAll(files.markers);
	await waitForExit(run, SCENARIO_LIMIT_MS);
	const finalState = readChildStateSidecar(sessionFile);
	const entries = parseJsonl(sessionFile);

	checks.check(
		"the child exited with code 0",
		!run.killedBy && run.exit?.code === 0,
		`code ${run.exit?.code} ${run.killedBy ?? ""}`,
	);

	if (off) {
		checks.check("subagent_status is not registered", tool === undefined);
		checks.check(
			"the child writes no state file",
			stateDuringRun.kind === "missing" && finalState.kind === "missing",
			finalState.kind,
		);
	} else {
		const rosterLine = views.roster?.text.split("\n").find((line) => line.startsWith("- observed-probe"));

		checks.check("subagent_status is registered", tool !== undefined);
		checks.check(
			"the state file names this child's process",
			stateDuringRun.kind === "ok" && stateDuringRun.state.pid === held?.marker.pid,
			stateDuringRun.kind,
		);
		checks.check(
			"roster lists the child with its running hold_step",
			rosterLine !== undefined && rosterLine.includes("· hold_step "),
			rosterLine,
		);
		checks.check(
			"status names the running hold_step",
			!views.status?.isError && /running: hold_step/.test(views.status?.text ?? ""),
			views.status?.text,
		);
		checks.check(
			"steps show the running hold_step call",
			!views.steps?.isError &&
				/tool hold_step/.test(views.steps?.text ?? "") &&
				/→ running$/m.test(views.steps?.text ?? ""),
			views.steps?.text,
		);
		checks.check("the transcript export has a header", exportFile?.header?.kind === "export", exportFile?.path);
		checks.check(
			"the export records the hold_step call",
			exportFile?.records.some((record) => record.kind === "tool_call" && record.tool === "hold_step") === true,
		);
		checks.check(
			"the final state is exited",
			finalState.kind === "ok" && finalState.state.state === "exited",
			finalState.kind === "ok" ? finalState.state.state : finalState.kind,
		);
	}

	return {
		summary: {
			parentPattern:
				"harness-as-parent: the harness launches the child and calls the real subagent_status tool in-process",
			views,
			export: exportFile
				? { path: exportFile.path, header: exportFile.header, records: exportFile.records.length }
				: null,
			classification: {
				"harness/observed-probe": classifyHarnessChild(childToolNames(files.markers, AGENT), ["hold_step"]),
			},
			timeline: timeline(entries),
		},
		sessions: { child: sessionFile, export: exportFile?.path },
	};
}

const RUNNERS = {
	nested: scenarioNested,
	mixed: scenarioMixed,
	standalone: scenarioStandalone,
	verifier: scenarioVerifier,
	rules: scenarioRules,
	flow: scenarioFlow,
	observe: scenarioObserve,
};

function selectedRuns() {
	const args = process.argv.slice(2);
	const all = Object.entries(SCENARIO_MODES).flatMap(([scenario, modes]) => modes.map((mode) => ({ scenario, mode })));

	if (args.length === 0) return all;

	return args.flatMap((arg) => {
		const [scenario, mode] = arg.split(":");

		if (!SCENARIO_MODES[scenario])
			throw new Error(
				`Unknown scenario ${JSON.stringify(scenario)}; choose from ${Object.keys(SCENARIO_MODES).join(", ")}.`,
			);

		if (mode !== undefined && !SCENARIO_MODES[scenario].includes(mode)) {
			throw new Error(
				`Scenario ${scenario} runs in ${SCENARIO_MODES[scenario].join(", ")}, not ${JSON.stringify(mode)}.`,
			);
		}

		return (mode ? [mode] : SCENARIO_MODES[scenario]).map((selected) => ({ scenario, mode: selected }));
	});
}

const runs = selectedRuns();

dropInheritedIdentity(process.env);

const ctx = setup("comms-matrix");

const fixture = prepareMatrixRoot(ctx);

const rows = [];

try {
	console.log(`model ${ctx.model}; runs ${runs.map((run) => `${run.scenario}:${run.mode}`).join(", ")}`);

	for (const { scenario, mode } of runs) {
		const label = `${scenario}-${mode}`;
		const workDir = join(ctx.tmpRoot, "work", label);

		const files = {
			workDir,
			fixture,
			markers: join(ctx.tmpRoot, "markers", label),
			sessionDir: join(ctx.tmpRoot, "sessions", label),
			parentSession: join(ctx.tmpRoot, "sessions", label, "harness-parent.jsonl"),
		};

		for (const dir of [workDir, files.markers, files.sessionDir]) mkdirSync(dir, { recursive: true });
		markerDirs.push(files.markers);
		console.log(`\n== ${label} ==`);
		const checks = createChecks(label);
		const startedAt = Date.now();
		let result = { summary: {}, sessions: {} };

		try {
			// Scenarios share one config root and run one after another.
			// oxlint-disable-next-line no-await-in-loop
			result = await RUNNERS[scenario](ctx, files, checks, mode === "off", mode === "sync");
		} catch (error) {
			checks.check("scenario ran to the end", false, error instanceof Error ? error.stack : String(error));
		} finally {
			killLeftovers(registry, [files.markers]);
		}

		const failed = checks.results.filter((entry) => entry.ok === false);
		const seconds = Math.round((Date.now() - startedAt) / 1000);

		const row = {
			scenario,
			mode,
			model: ctx.model,
			outcome: failed.length === 0 ? "pass" : "fail",
			seconds,
			failed: failed.map((entry) => entry.name),
		};

		rows.push(row);

		const evidence = saveEvidence(
			label,
			{ ...row, ...result.summary, checks: checks.results },
			result.sessions,
			files.markers,
		);

		console.log(`  ${row.outcome.toUpperCase()} ${label} in ${seconds} s${evidence ? `; evidence ${evidence}` : ""}`);
	}
} finally {
	killLeftovers(registry, markerDirs);
	ctx.cleanup();
}

if (process.env[EVIDENCE_ENV]) {
	writeFileSync(
		join(process.env[EVIDENCE_ENV], "matrix.json"),
		`${JSON.stringify({ model: ctx.model, rows }, null, 2)}\n`,
		"utf8",
	);
}

console.log("\nscenario | mode | outcome | seconds");

for (const row of rows) console.log(`${row.scenario} | ${row.mode} | ${row.outcome} | ${row.seconds}`);

if (rows.some((row) => row.outcome !== "pass")) process.exitCode = 1;
