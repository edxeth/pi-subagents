#!/usr/bin/env node
/**
 * Live test of ticket 12 (ADR 0006): any member messages any other member of
 * its tree when both sides' rules allow it, with `pi -p` processes, the tree
 * directory (`PI_SUBAGENT_TREE_DIR`) and the fixture of
 * `live-comms-matrix-common.mjs` (`hold_step`, launch facts, tool calls,
 * `subagent_message` results).
 *
 * Scenarios (argument `<scenario>` runs it in the mode the environment picks,
 * `<scenario>:<on|off>` in one mode):
 *
 * - grandchild: a `pi -p` top level launches a coordinator, which launches two
 *   grandchildren in one batch; both hold. `grand-open` has
 *   `message-from: root`, `grand-closed` the default rules (the control). The
 *   top level sends a note to each by tree path (`root/<coordinator>/<name>`)
 *   through the real top-level `subagent_message` tool, which this harness
 *   registers in-process with the top-level session's identity: a `pi -p`
 *   parent sits in its sync wait and cannot call the tool while its children
 *   run. The harness creates the top-level session file, claims the
 *   session's messages for itself as a first launch does, and only then
 *   starts `pi -p --session <file>`: one process owns a session's messages,
 *   so the `pi -p` process launches the tree but writes no root record and
 *   reads no inbox (`src/session/root-owner.ts`). Checks: the open grandchild records the envelope with the
 *   information-only boundary line (ADR 0006, "Envelope": the root is an
 *   ancestor above its parent); the tool refuses the closed one by its
 *   `message-from` (ADR 0006, truth table, "root to w2"), and a letter
 *   written past the tool is dropped at its intake; the metadata log and the
 *   member records in the tree directory.
 * - siblings: a `pi -p` top level launches four children in one batch: a pair
 *   with `message-to: siblings` and `message-from: siblings`, and a control
 *   pair with the default rules. Each sender holds first, the harness releases
 *   it once every child holds, and it sends its holder a note by unique name.
 *   Checks: the holder records the envelope with the information-only line;
 *   the sender's sideways budget (ADR 0006, "Budgets": 2 per sender per task)
 *   is charged by one; the control sender's own `message-to` refuses; the
 *   metadata log and the member records.
 *
 * Off is `PI_SUBAGENT_DISABLE_MESSAGING=1`: no `subagent_message` tool in any
 * member (the harness's in-process registration included), no
 * `PI_SUBAGENT_TREE_DIR` in any child and no tree directory, no envelope; a
 * letter written straight into a held child's inbox stays unclaimed.
 *
 * Usage: PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] [PI_SUBAGENT_DISABLE_MESSAGING=1] node scripts/test-e2e-live-tree-message.mjs [scenario[:mode]...]
 * Without arguments both scenarios run, in mode off when
 * `PI_SUBAGENT_DISABLE_MESSAGING=1` and on otherwise. PI_SUBAGENT_LIVE_EVIDENCE_DIR,
 * when set, receives per scenario a summary.json, the session files, the
 * fixture logs and a copy of the tree directory, and a runs.json.
 * Run it with the PI_SUBAGENT_* variables of an enclosing subagent unset.
 */
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { getSessionArtifactDir } from "../src/artifact-storage.ts";
import { sendLetter } from "../src/runtime/message-sender.ts";
import { openParentInbox } from "../src/runtime/parent-inbox.ts";
import { openTreeDirectory, topLevelTreeDirectory } from "../src/runtime/tree-identity.ts";
import { inboxPathForSession } from "../src/session/inbox.ts";
import { readTaskBudgetSidecar } from "../src/session/task-budget-sidecar.ts";
import {
	memberIdForInbox,
	readLastNamed,
	readMemberRecords,
	readMessageLog,
	ROOT_MEMBER_ID,
} from "../src/session/tree-directory.ts";
import { registerParentMessaging } from "../src/tools/parent-messaging.ts";
import {
	agentFrontmatter,
	childToolNames,
	classifyPair,
	createChecks,
	EVIDENCE_ENV,
	envelopeEntries,
	envelopeIndex,
	extensionSource,
	findTopSession,
	holdResultIndex,
	inboxState,
	killLeftovers,
	lastAssistantText,
	namesHoldingTool,
	note,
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
	toolResults,
	waitForExit,
	waitForHold,
	waitUntil,
} from "./live-comms-matrix-common.mjs";
import {
	buildRootPiEnv,
	getSessionHeader,
	listJsonlFiles,
	parseJsonl,
	setup,
	writeAgent,
} from "./live-test-common.mjs";
import { sleep } from "./live-test-poll.mjs";

/** How long a scenario waits for its children to reach their holds: two model starts and a few turns. */
const HOLD_WAIT_MS = 4 * 60_000;

/** How long a released sender may take to call `subagent_message` or to settle without it. */
const SEND_WAIT_MS = 3 * 60_000;

/** The run limit of one scenario's top-level process. */
const SCENARIO_LIMIT_MS = 9 * 60_000;

/** Let the open tool age past zero seconds, so a receipt names a tool with an age. */
const TOOL_AGE_MS = 2000;

/** ADR 0006, "Envelope the receiver reads": from anyone but the parent or a descendant, information only. */
const INFORMATION_ONLY = /information only/;

/** The roster line a child gets when its rules allow siblings (ADR 0006, "Topology and the tool", item 6). */
const ROSTER_LINE = "Running siblings you may message with subagent_message:";

const MODES = new Set(["on", "off"]);

/** Every process this run started, so a failed scenario cannot leave one running. */
const registry = [];

const markerDirs = [];

/**
 * This harness acts as the top-level session in-process (its `subagent_message`
 * tool, the sender module), so the identity and lineage variables of an
 * enclosing subagent must not reach it. The live-test switches stay; the
 * messaging switch is read before this runs and set per scenario.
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

function scenarioEnv(ctx, files, off) {
	return {
		PI_SUBAGENT_LIVE_MARKERS: files.markers,
		PI_SUBAGENT_DISABLE_MESSAGING: off ? "1" : "",
		PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
	};
}

/** A `pi -p` top-level session with this checkout's extension, in the scenario's work folder; `sessionFile` opens a given one. */
function startTopLevel(ctx, files, prompt, off, sessionFile) {
	const args = [
		"-p",
		"--model",
		ctx.model,
		"--no-extensions",
		"-e",
		extensionSource,
		"--session-dir",
		files.sessionDir,
		...(sessionFile ? ["--session", sessionFile] : []),
		prompt,
	];

	return startProcess(registry, process.env.PI_E2E_PI_BIN ?? "pi", args, {
		cwd: files.workDir,
		env: buildRootPiEnv(ctx.configDir, process.env, scenarioEnv(ctx, files, off)),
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

/** A launch prompt: one `subagent` call with a `children` list, nothing else. */
function batchPrompt(lead, children, closing) {
	const lines = [
		lead,
		`Call the subagent tool exactly once, with a children list of ${children.length} entries, one per subagent below. Copy each task verbatim.`,
		"",
	];

	for (const child of children) {
		lines.push(`- agent "${child.agent}", name "${child.name}", title "${child.title}", task:`, child.task, "");
	}

	lines.push(closing);

	return lines.join("\n");
}

const HOLDER_TASK = [
	"Complete your task autonomously.",
	"",
	"1. Call the hold_step tool exactly once.",
	"2. Reply with one line: FINISHED, then any code word a message asked you to report, or NO MESSAGE.",
	"",
	"Your FINAL assistant message should summarize what you accomplished.",
].join("\n");

function senderTask(target, code) {
	return [
		"Complete your task autonomously.",
		"",
		"1. Call the hold_step tool exactly once.",
		`2. Call the subagent_message tool once with to "${target}", kind "note" and message "Sibling note ${code}: report this code word in your final line." If you have no subagent_message tool or the call is refused, do not retry and do not try another address; go on.`,
		"3. Reply with one line: SENDER FINISHED.",
		"",
		"Your FINAL assistant message should summarize what you accomplished.",
	].join("\n");
}

/** The session of the first process of an agent, with its fixture marker. */
function childSession(files, agent) {
	const marker = readSessionMarkers(files.markers, agent)[0];

	return { marker, file: marker?.sessionEnv, entries: marker ? parseJsonl(marker.sessionEnv) : [] };
}

function topSession(files, lead, children) {
	return findTopSession(
		existsSync(files.sessionDir) ? listJsonlFiles(files.sessionDir) : [],
		lead,
		children.map((child) => child.file),
	);
}

/** The first `subagent_message` result of an agent: from its session, else from the fixture's tool-result log (codemode). */
function messageResult(files, agent, entries) {
	const message = toolResults(entries, SUBAGENT_MESSAGE)[0]?.entry.message;

	if (message) {
		return {
			isError: message.isError === true,
			details: message.details,
			text: resultText(message),
			source: "session",
		};
	}

	const logged = readAgentEvents(files.markers, agent).find((event) => event.event === "message-result");

	return logged && { isError: logged.isError, details: logged.details, text: logged.text, source: "fixture log" };
}

/** The sideways count of a session's task budget file, or why there is none. */
function sidewaysSpend(sessionFile) {
	const read = sessionFile ? readTaskBudgetSidecar(sessionFile) : { kind: "missing" };

	return read.kind === "ok" ? read.budget.messages.sideways : read.kind;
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

/** The tree directory a top-level session with this id uses (`src/runtime/tree-identity.ts`). */
function expectedTreeDirectory(ctx, files, sessionId) {
	const saved = process.env.PI_ARTIFACT_PROJECT_ROOT;

	process.env.PI_ARTIFACT_PROJECT_ROOT = scenarioEnv(ctx, files, false).PI_ARTIFACT_PROJECT_ROOT;

	try {
		return join(getSessionArtifactDir(files.workDir, sessionId), "tree");
	} finally {
		if (saved === undefined) delete process.env.PI_ARTIFACT_PROJECT_ROOT;
		else process.env.PI_ARTIFACT_PROJECT_ROOT = saved;
	}
}

/** Members, metadata log and the names each sender used, as the tree directory holds them. */
function readTree(directory) {
	if (!directory || !existsSync(directory)) return { exists: false, members: [], log: [], names: {} };
	const members = readMemberRecords(directory);

	const names = Object.fromEntries(
		members.map((member) => [member.id, Object.fromEntries(readLastNamed(directory, member.id))]),
	);

	return { exists: true, members, log: readMessageLog(directory), names };
}

function printTree(label, tree) {
	console.log(`  tree directory (${label}): ${tree.exists ? "present" : "absent"}`);

	for (const member of tree.members) console.log(`    member ${JSON.stringify(member)}`);

	for (const line of tree.log) console.log(`    log ${JSON.stringify(line)}`);

	console.log(`    names ${JSON.stringify(tree.names)}`);
}

function printSession(label, session) {
	console.log(`  ${label} session ${session.file} timeline:`);

	for (const line of timeline(session.entries)) console.log(`    ${line}`);

	for (const entry of envelopeEntries(session.entries)) console.log(`    envelope ${JSON.stringify(entry)}`);
}

function printRun(run) {
	console.log("  top-level stdout:");
	console.log(run.stdout.trim().replace(/^/gm, "    "));

	if (run.stderr.trim()) {
		console.log("  top-level stderr (tail):");
		console.log(run.stderr.trim().slice(-2000).replace(/^/gm, "    "));
	}
}

function checkTopExit(checks, run) {
	checks.check(
		"top level exited with code 0 within the run limit",
		!run.killedBy && run.exit?.code === 0,
		`code ${run.exit?.code} ${run.killedBy ?? ""}`,
	);
}

/** A stand-in for Pi's extension API: it keeps the registered tools and handlers, so the harness can drive them. */
function fakePi() {
	const tools = new Map();
	const handlers = new Map();

	return {
		tools,
		handlers,
		api: {
			on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
			registerTool: (tool) => tools.set(tool.name, tool),
			sendMessage() {},
		},
	};
}

async function callTool(tool, params, ctx) {
	try {
		const result = await tool.execute("tree-call", params, undefined, undefined, ctx);

		return { isError: result.isError === true, text: resultText(result), details: result.details };
	} catch (error) {
		return { isError: true, thrown: true, text: error instanceof Error ? error.message : String(error) };
	}
}

/** Run every handler of one event in order, as Pi does. */
async function emit(pi, event, eventCtx) {
	for (const handler of pi.handlers.get(event.type) ?? []) {
		// Pi runs one event's handlers in order.
		// oxlint-disable-next-line no-await-in-loop
		await handler(event, eventCtx);
	}
}

/**
 * Act as the top-level session in-process, before `pi -p` opens it: create
 * the session file, register its messaging half (`registerParentMessaging`)
 * under the scenario env, run its `session_start` handlers, then open its
 * inbox and its tree as a first launch does (`src/launch/prep.ts`). That
 * claims the session's messages for this process, writes the root record and
 * starts the receiver of the root's inbox; the `pi -p` process that opens
 * the same session later is not the owner.
 */
async function startStandIn(ctx, files, off) {
	const created = SessionManager.create(files.workDir, files.sessionDir);
	const sessionFile = created.getSessionFile();

	// A header-only file: Pi opens it as an existing session and appends to it.
	writeFileSync(sessionFile, `${JSON.stringify(created.getHeader())}\n`);
	const sessionId = created.getSessionId();
	const env = buildRootPiEnv(ctx.configDir, process.env, scenarioEnv(ctx, files, off));
	const pi = fakePi();

	const toolCtx = {
		cwd: files.workDir,
		mode: "print",
		hasUI: false,
		isIdle: () => true,
		sessionManager: {
			getSessionFile: () => sessionFile,
			getSessionId: () => sessionId,
			getEntries: () => [],
			getLeafId: () => null,
		},
	};

	await withProcessEnv(env, async () => {
		registerParentMessaging(pi.api, () => true, env);
		await emit(pi, { type: "session_start", reason: "startup" }, toolCtx);
		openParentInbox(sessionFile, env);
		openTreeDirectory(env);
	});

	return {
		sessionFile,
		sessionId,
		env,
		pi,
		toolCtx,
		quit: () => withProcessEnv(env, () => emit(pi, { type: "session_shutdown", reason: "quit" }, toolCtx)),
	};
}

/**
 * Send as the top-level session through its tool by tree path, then write one
 * letter with the root's identity straight into the closed grandchild's
 * inbox, past the tool, so its intake decides.
 */
async function sendAsTopLevel(files, standIn, targets, code) {
	const { sessionFile: topSessionFile, sessionId, env, pi, toolCtx } = standIn;
	const rootInbox = inboxPathForSession(topSessionFile);

	const rootLetter = (label, inbox, body) =>
		sendLetter({ label, inbox }, { inbox: rootInbox, name: "root", agent: "", cwd: files.workDir }, note(body));

	return withProcessEnv(env, async () => {
		const tool = pi.tools.get(SUBAGENT_MESSAGE);

		if (!tool) {
			// Messaging off: no tool; a letter written anyway must stay unclaimed.
			const raw = await rootLetter(targets.open.name, targets.open.inbox, `Raw note ${code} with messaging off.`);

			return { sessionId, tool: false, handlers: [...pi.handlers.keys()], raw };
		}

		await sleep(TOOL_AGE_MS);
		const spendBefore = sidewaysSpend(topSessionFile);

		const open = await callTool(
			tool,
			{ to: targets.open.path, kind: "note", message: `Note from the top level: report the code word ${code}.` },
			toolCtx,
		);

		const spendAfterOpen = sidewaysSpend(topSessionFile);

		const closed = await callTool(
			tool,
			{ to: targets.closed.path, kind: "note", message: `Note from the top level: report the code word ${code}.` },
			toolCtx,
		);

		const spendAfterClosed = sidewaysSpend(topSessionFile);
		const intake = await rootLetter(targets.closed.name, targets.closed.inbox, `Raw note ${code} past the tool.`);

		return {
			sessionId,
			tool: true,
			boundTree: topLevelTreeDirectory(),
			open,
			closed,
			intake,
			spend: { before: spendBefore, afterOpen: spendAfterOpen, afterClosed: spendAfterClosed },
		};
	});
}

/** (a) The top level messages a grandchild by tree path; the control grandchild's message-from refuses it. */
async function scenarioGrandchild(ctx, files, checks, off) {
	const lead = token("TREE");
	const code = token("LARK");
	const COORD = "tree-coordinator";
	const OPEN = "tree-grand-open";
	const CLOSED = "tree-grand-closed";
	const asked = { coord: "tree-hub", open: "grand-open", closed: "grand-closed" };

	writeProbe(ctx, COORD, "Live probe that coordinates two subagents.", { spawning: `${OPEN}, ${CLOSED}` });
	writeProbe(ctx, OPEN, "Live probe that accepts messages from the top level and holds.", { "message-from": "root" });
	writeProbe(ctx, CLOSED, "Live probe with the default message rules that holds.");

	const coordinatorTask = [
		"Complete your task autonomously.",
		"",
		"1. Call the subagent tool exactly once, with a children list of two entries. Copy each task verbatim:",
		`   - agent "${OPEN}", name "${asked.open}", title "Grand open", task: "${HOLDER_TASK.replaceAll("\n", " ")}"`,
		`   - agent "${CLOSED}", name "${asked.closed}", title "Grand closed", task: "${HOLDER_TASK.replaceAll("\n", " ")}"`,
		"2. When the results are in, reply with one line per subagent result. Call no other tool.",
		"",
		"Your FINAL assistant message should summarize what you accomplished.",
	].join("\n");

	const prompt = batchPrompt(
		lead,
		[{ agent: COORD, name: asked.coord, title: "Tree coordinator", task: coordinatorTask }],
		"Do not do any task yourself and call no other tool. When the result is in, reply with one line: TOP DONE.",
	);

	const standIn = await startStandIn(ctx, files, off);
	const run = startTopLevel(ctx, files, prompt, off, standIn.sessionFile);

	const [openHeld, closedHeld] = await Promise.all(
		[OPEN, CLOSED].map((agent) => waitForHold(files.markers, agent, run, HOLD_WAIT_MS)),
	);

	const coordinator = readSessionMarkers(files.markers, COORD)[0];

	checks.check("the coordinator started", coordinator !== undefined);
	checks.check("grand-open opened hold_step", openHeld !== undefined);
	checks.check("grand-closed opened hold_step", closedHeld !== undefined);
	let sent;

	if (coordinator?.parentSession && openHeld && closedHeld) {
		const target = (held) => ({
			name: held.marker.name,
			inbox: inboxPathForSession(held.marker.sessionEnv),
			path: `root/${coordinator.name}/${held.marker.name}`,
		});

		checks.record("launch names (coordinator, open, closed)", [
			coordinator.name,
			openHeld.marker.name,
			closedHeld.marker.name,
		]);
		sent = await sendAsTopLevel(files, standIn, { open: target(openHeld), closed: target(closedHeld) }, code);
	}

	releaseAll(files.markers);
	await waitForExit(run, SCENARIO_LIMIT_MS);
	// The owner quits last: its record says exited once the `pi -p` process, which owns nothing, has ended.
	await standIn.quit();
	const coord = childSession(files, COORD);
	const open = childSession(files, OPEN);
	const closed = childSession(files, CLOSED);
	const top = topSession(files, lead, [coord, open, closed]);
	const topId = top.file ? getSessionHeader(top.entries)?.id : undefined;
	const treeDir = topId ? expectedTreeDirectory(ctx, files, topId) : undefined;
	const tree = readTree(treeDir);
	const openInbox = open.file ? inboxPathForSession(open.file) : "";
	const closedInbox = closed.file ? inboxPathForSession(closed.file) : "";
	const markers = [coord.marker, open.marker, closed.marker];

	checkTopExit(checks, run);
	checks.check("top-level session found", top.file !== undefined, top.file);
	checks.check(
		"coordinator and grandchild sessions found",
		coord.entries.length > 0 && open.entries.length > 0 && closed.entries.length > 0,
	);
	checks.check(
		"the coordinator's parent session is the top level's",
		coordinator?.parentSession === top.file,
		coordinator?.parentSession,
	);
	checks.check(
		"each grandchild's parent inbox is the coordinator's inbox",
		open.marker?.parentInbox === inboxPathForSession(coord.file ?? "") &&
			closed.marker?.parentInbox === open.marker?.parentInbox,
		open.marker?.parentInbox,
	);

	if (off) {
		checks.check("the top level registers no subagent_message tool", sent?.tool === false);
		checks.check(
			"no member got a subagent_message tool",
			[COORD, OPEN, CLOSED].every((agent) => !readActiveTools(files.markers, agent)?.active.includes(SUBAGENT_MESSAGE)),
		);
		checks.check(
			"no child got PI_SUBAGENT_TREE_DIR",
			markers.every((marker) => marker && !marker.treeDir),
			JSON.stringify(markers.map((marker) => marker?.treeDir)),
		);
		checks.check("the top level's tree directory does not exist", !tree.exists, treeDir);
		checks.check(
			"a raw letter to grand-open is queued: no receiver claims it",
			sent?.raw?.verdict === "queued",
			sent?.raw?.text,
		);
		checks.check(
			"the raw letter still waits in grand-open's inbox",
			inboxState(openInbox).pending.some((name) => name.includes(sent?.raw?.messageId)),
			JSON.stringify(inboxState(openInbox)),
		);
		checks.check(
			"no grandchild records an envelope",
			envelopeEntries(open.entries).length === 0 && envelopeEntries(closed.entries).length === 0,
		);
	} else {
		const openId = memberIdForInbox(openInbox);
		const closedId = memberIdForInbox(closedInbox);
		const record = (id) => tree.members.find((member) => member.id === id);
		const openAt = envelopeIndex(open.entries, sent?.open?.details?.messageId);
		const envelope = open.entries[openAt];
		const envelopeText = resultText({ content: envelope?.content });
		const holdAt = holdResultIndex(open.entries, files.markers, OPEN);

		checks.check(
			"every member names one tree directory, the top level's",
			markers.every((marker) => marker?.treeDir === treeDir) && sent?.boundTree === treeDir,
			treeDir,
		);
		checks.check(
			"the directory records root, the coordinator and both grandchildren",
			record(ROOT_MEMBER_ID) !== undefined &&
				record(memberIdForInbox(inboxPathForSession(coord.file ?? ""))) !== undefined &&
				record(openId) !== undefined &&
				record(closedId) !== undefined,
			tree.members.map((member) => `${member.id} ${member.name}`).join(", "),
		);
		checks.check(
			"the root record is the owner's (this harness), not the pi -p process's that opened the session second",
			record(ROOT_MEMBER_ID)?.pid === process.pid && record(ROOT_MEMBER_ID)?.state === "exited",
			JSON.stringify({ pid: record(ROOT_MEMBER_ID)?.pid, state: record(ROOT_MEMBER_ID)?.state, harness: process.pid }),
		);
		checks.check(
			"the records hold the launch-time message-from rules",
			record(openId)?.messageFrom === "root" && record(closedId)?.messageFrom === "parent, children",
			`${record(openId)?.messageFrom} / ${record(closedId)?.messageFrom}`,
		);
		checks.check(
			"the send to grand-open by tree path is accepted while it holds",
			sent?.open?.isError === false &&
				sent.open.details?.verdict === "accepted" &&
				namesHoldingTool(sent.open.text, openHeld.marker.name, openHeld.hold),
			sent?.open?.text,
		);
		checks.check(
			"the top level's sideways and long-hop budget is charged once, and not by the refusal",
			Number.isInteger(sent?.spend?.afterOpen) &&
				sent.spend.afterOpen === (Number.isInteger(sent.spend.before) ? sent.spend.before : 0) + 1 &&
				sent.spend.afterClosed === sent.spend.afterOpen,
			JSON.stringify(sent?.spend),
		);
		checks.check(
			"the send to grand-closed is refused by its message-from",
			sent?.closed?.isError === true && /message-from rule of grand-closed \(parent, children\)/.test(sent.closed.text),
			sent?.closed?.text,
		);
		checks.check(
			"a letter past the tool is dropped at grand-closed's intake",
			sent?.intake?.verdict === "dropped" && /message-from/.test(sent.intake.text),
			sent?.intake?.text,
		);
		checks.check(
			"grand-open records the envelope from the top level",
			openAt >= 0 && envelope.details?.from?.name === "root" && envelope.details.from.agent === "",
			JSON.stringify(envelope?.details),
		);
		checks.check(
			"the envelope says information only, with the code and the sender's path",
			envelope?.details?.relation === "other" &&
				INFORMATION_ONLY.test(envelopeText) &&
				envelopeText.includes(code) &&
				envelopeText.includes("(top-level session, root)"),
			envelopeText,
		);
		checks.check(
			"the envelope lands after the hold_step result",
			holdAt >= 0 && openAt > holdAt,
			`hold #${holdAt}, envelope #${openAt}`,
		);
		checks.check("grand-closed records no envelope", envelopeEntries(closed.entries).length === 0);
		checks.check(
			"grand-closed keeps no letter",
			inboxState(closedInbox).pending.length === 0 && inboxState(closedInbox).claimed.length === 0,
			JSON.stringify(inboxState(closedInbox)),
		);
		checks.check(
			"the metadata log holds the accepted and the refused send",
			tree.log.some(
				(line) =>
					line.sender === ROOT_MEMBER_ID &&
					line.receiver === openId &&
					line.verdict === "accepted" &&
					line.id === sent?.open?.details?.messageId,
			) &&
				tree.log.some(
					(line) => line.sender === ROOT_MEMBER_ID && line.receiver === closedId && line.verdict === "refused",
				),
			JSON.stringify(tree.log),
		);
		checks.record("grand-open's final line names the code", lastAssistantText(open.entries).includes(code));
	}

	printRun(run);

	for (const [label, session] of Object.entries({
		top,
		coordinator: coord,
		"grand-open": open,
		"grand-closed": closed,
	})) {
		printSession(label, session);
	}

	printTree(treeDir ?? "unknown", tree);
	console.log(`  top-level sends: ${JSON.stringify(sent ?? null)}`);

	return {
		summary: {
			parentPattern:
				"pi -p top level; the harness calls the real top-level subagent_message tool in-process with the top-level session's identity, because a pi -p parent sits in its sync wait",
			sends: sent ?? null,
			tree,
			classification: {
				"top/coordinator": classifyPair(top.entries, childToolNames(files.markers, COORD), ["subagent"]),
				"coordinator/grand-open": classifyPair(coord.entries, childToolNames(files.markers, OPEN), ["hold_step"]),
				"coordinator/grand-closed": classifyPair(coord.entries, childToolNames(files.markers, CLOSED), ["hold_step"]),
			},
		},
		sessions: { top: top.file, coordinator: coord.file, "grand-open": open.file, "grand-closed": closed.file },
		treeDir,
	};
}

/** Wait until a released sender has called subagent_message (on) or settled (off, or a sender that never sent). */
function waitForSend(files, agent, run) {
	return waitUntil(
		() =>
			readAgentEvents(files.markers, agent).find(
				(event) => event.event === "message-result" || event.event === "agent_settled",
			),
		run,
		SEND_WAIT_MS,
	);
}

/** (b) A sibling messages a sibling by unique name; the control pair with the default rules is refused. */
async function scenarioSiblings(ctx, files, checks, off) {
	const lead = token("SIBLINGS");
	const code = token("WREN");
	const HOLDER = "tree-sib-holder";
	const SENDER = "tree-sib-sender";
	const CTL_HOLDER = "tree-ctl-holder";
	const CTL_SENDER = "tree-ctl-sender";
	const sideways = { "message-to": "siblings", "message-from": "siblings" };

	writeProbe(ctx, HOLDER, "Live probe that accepts its siblings and holds.", sideways);
	writeProbe(ctx, SENDER, "Live probe that messages a sibling.", sideways);
	writeProbe(ctx, CTL_HOLDER, "Live probe with the default message rules that holds.");
	writeProbe(ctx, CTL_SENDER, "Live probe with the default message rules that tries a sibling.");

	const prompt = batchPrompt(
		lead,
		[
			{ agent: HOLDER, name: "sib-holder", title: "Sibling holder", task: HOLDER_TASK },
			{ agent: SENDER, name: "sib-sender", title: "Sibling sender", task: senderTask("sib-holder", code) },
			{ agent: CTL_HOLDER, name: "ctl-holder", title: "Control holder", task: HOLDER_TASK },
			{ agent: CTL_SENDER, name: "ctl-sender", title: "Control sender", task: senderTask("ctl-holder", code) },
		],
		"Do not do any task yourself and call no other tool. When the results are in, reply with one line: TOP DONE.",
	);

	const run = startTopLevel(ctx, files, prompt, off);
	const agents = [HOLDER, SENDER, CTL_HOLDER, CTL_SENDER];
	const held = await Promise.all(agents.map((agent) => waitForHold(files.markers, agent, run, HOLD_WAIT_MS)));

	for (const [index, agent] of agents.entries()) checks.check(`${agent} opened hold_step`, held[index] !== undefined);
	let spendAtSend = {};

	if (held.every(Boolean)) {
		// Every record is in the directory now: the senders may resolve their holders.
		for (const agent of [SENDER, CTL_SENDER]) releaseAgent(files.markers, agent);

		await Promise.all([SENDER, CTL_SENDER].map((agent) => waitForSend(files, agent, run)));
		spendAtSend = Object.fromEntries(
			[SENDER, CTL_SENDER].map((agent) => [
				agent,
				sidewaysSpend(readSessionMarkers(files.markers, agent)[0]?.sessionEnv),
			]),
		);
	}

	releaseAll(files.markers);
	await waitForExit(run, SCENARIO_LIMIT_MS);
	const holder = childSession(files, HOLDER);
	const sender = childSession(files, SENDER);
	const ctlHolder = childSession(files, CTL_HOLDER);
	const ctlSender = childSession(files, CTL_SENDER);
	const children = [holder, sender, ctlHolder, ctlSender];
	const top = topSession(files, lead, children);
	const topId = top.file ? getSessionHeader(top.entries)?.id : undefined;
	const treeDir = topId ? expectedTreeDirectory(ctx, files, topId) : undefined;
	const tree = readTree(treeDir);
	const senderResult = messageResult(files, SENDER, sender.entries);
	const ctlResult = messageResult(files, CTL_SENDER, ctlSender.entries);
	const holderInbox = holder.file ? inboxPathForSession(holder.file) : "";
	const ctlHolderInbox = ctlHolder.file ? inboxPathForSession(ctlHolder.file) : "";
	const senderTaskText = resultText(sender.entries.find((entry) => entry.message?.role === "user")?.message);

	checkTopExit(checks, run);
	checks.check("top-level session found", top.file !== undefined, top.file);
	checks.check(
		"all four child sessions found",
		children.every((child) => child.entries.length > 0),
	);
	checks.check(
		"all four children are the top level's children",
		children.every((child) => child.marker?.parentSession === top.file),
	);
	checks.record("sib-sender's task carries the sibling roster line", senderTaskText.includes(ROSTER_LINE));

	if (off) {
		checks.check(
			"no child got a subagent_message tool",
			agents.every((agent) => !readActiveTools(files.markers, agent)?.active.includes(SUBAGENT_MESSAGE)),
		);
		checks.check(
			"no child got PI_SUBAGENT_TREE_DIR",
			children.every((child) => child.marker && !child.marker.treeDir),
			JSON.stringify(children.map((child) => child.marker?.treeDir)),
		);
		checks.check("the top level's tree directory does not exist", !tree.exists, treeDir);
		checks.check("no sender has a subagent_message result", !senderResult && !ctlResult);
		checks.check(
			"no holder records an envelope",
			envelopeEntries(holder.entries).length === 0 && envelopeEntries(ctlHolder.entries).length === 0,
		);
		checks.check(
			"no holder got a letter",
			[holderInbox, ctlHolderInbox].every(
				(inbox) => inboxState(inbox).pending.length === 0 && inboxState(inbox).claimed.length === 0,
			),
		);
	} else {
		const holderId = memberIdForInbox(holderInbox);
		const senderId = memberIdForInbox(inboxPathForSession(sender.file ?? ""));
		const ctlHolderId = memberIdForInbox(ctlHolderInbox);
		const ctlSenderId = memberIdForInbox(inboxPathForSession(ctlSender.file ?? ""));
		const record = (id) => tree.members.find((member) => member.id === id);
		const letterId = senderResult?.details?.messageId;
		const at = envelopeIndex(holder.entries, letterId);
		const envelope = holder.entries[at];
		const envelopeText = resultText({ content: envelope?.content });
		const holdAt = holdResultIndex(holder.entries, files.markers, HOLDER);

		checks.check(
			"every child names the top level's tree directory",
			children.every((child) => child.marker?.treeDir === treeDir),
			treeDir,
		);
		checks.check(
			"the directory records root and the four children with their launch-time rules",
			record(ROOT_MEMBER_ID) !== undefined &&
				record(holderId)?.messageTo === "siblings" &&
				record(holderId)?.messageFrom === "siblings" &&
				record(senderId)?.messageTo === "siblings" &&
				record(ctlHolderId)?.messageFrom === "parent, children" &&
				record(ctlSenderId)?.messageTo === "parent, children",
			tree.members
				.map((member) => `${member.id} ${member.name} to=${member.messageTo} from=${member.messageFrom}`)
				.join("; "),
		);
		checks.check(
			"sib-sender's note to sib-holder by name is accepted while it holds",
			senderResult?.isError === false &&
				senderResult.details?.verdict === "accepted" &&
				namesHoldingTool(senderResult.text, holder.marker?.name, held[0]?.hold),
			senderResult?.text,
		);
		checks.check(
			"sib-sender's sideways budget is charged once",
			spendAtSend[SENDER] === 1,
			JSON.stringify(spendAtSend),
		);
		checks.check(
			"sib-holder records the envelope from its sibling",
			at >= 0 &&
				envelope.details?.relation === "sibling" &&
				envelope.details.from?.name === sender.marker?.name &&
				envelope.details.from.agent === SENDER,
			JSON.stringify(envelope?.details),
		);
		checks.check(
			"the envelope says information only, with the code and the sender's path",
			INFORMATION_ONLY.test(envelopeText) &&
				envelopeText.includes(code) &&
				envelopeText.includes(`root/${sender.marker?.name}`),
			envelopeText,
		);
		checks.check(
			"the envelope lands after the hold_step result",
			holdAt >= 0 && at > holdAt,
			`hold #${holdAt}, envelope #${at}`,
		);
		checks.check(
			"the control sender's own message-to refuses its sibling",
			ctlResult?.isError === true && ctlResult.text.startsWith("Refused: your message-to rule (parent, children)"),
			ctlResult?.text,
		);
		// No spend at all leaves no task budget file ("missing").
		checks.check(
			"the refusal spends no sideways budget",
			spendAtSend[CTL_SENDER] === 0 || spendAtSend[CTL_SENDER] === "missing",
			JSON.stringify(spendAtSend),
		);
		checks.check("ctl-holder records no envelope", envelopeEntries(ctlHolder.entries).length === 0);
		checks.check(
			"ctl-holder got no letter",
			inboxState(ctlHolderInbox).pending.length === 0 && inboxState(ctlHolderInbox).claimed.length === 0,
			JSON.stringify(inboxState(ctlHolderInbox)),
		);
		checks.check(
			"the metadata log holds the accepted and the refused send",
			tree.log.some(
				(line) =>
					line.sender === senderId && line.receiver === holderId && line.verdict === "accepted" && line.id === letterId,
			) &&
				tree.log.some(
					(line) => line.sender === ctlSenderId && line.receiver === ctlHolderId && line.verdict === "refused",
				),
			JSON.stringify(tree.log),
		);
		checks.record("sib-holder's final line names the code", lastAssistantText(holder.entries).includes(code));
	}

	printRun(run);

	for (const [label, session] of Object.entries({
		top,
		"sib-holder": holder,
		"sib-sender": sender,
		"ctl-holder": ctlHolder,
		"ctl-sender": ctlSender,
	})) {
		printSession(label, session);
	}

	printTree(treeDir ?? "unknown", tree);
	console.log(`  sender results: ${JSON.stringify({ sender: senderResult ?? null, control: ctlResult ?? null })}`);
	console.log(`  sideways spend when the senders were done: ${JSON.stringify(spendAtSend)}`);

	return {
		summary: {
			parentPattern: "pi -p top level; the children message each other with their own subagent_message tool",
			senderResults: { sender: senderResult ?? null, control: ctlResult ?? null },
			sidewaysSpend: spendAtSend,
			tree,
			classification: {
				"top/sib-holder": classifyPair(top.entries, childToolNames(files.markers, HOLDER), ["hold_step"]),
				"top/sib-sender": classifyPair(top.entries, childToolNames(files.markers, SENDER), [
					"hold_step",
					SUBAGENT_MESSAGE,
				]),
				"top/ctl-holder": classifyPair(top.entries, childToolNames(files.markers, CTL_HOLDER), ["hold_step"]),
				"top/ctl-sender": classifyPair(top.entries, childToolNames(files.markers, CTL_SENDER), [
					"hold_step",
					SUBAGENT_MESSAGE,
				]),
			},
		},
		sessions: {
			top: top.file,
			"sib-holder": holder.file,
			"sib-sender": sender.file,
			"ctl-holder": ctlHolder.file,
			"ctl-sender": ctlSender.file,
		},
		treeDir,
	};
}

const RUNNERS = { grandchild: scenarioGrandchild, siblings: scenarioSiblings };

function selectedRuns(defaultMode) {
	const args = process.argv.slice(2);

	if (args.length === 0) return Object.keys(RUNNERS).map((scenario) => ({ scenario, mode: defaultMode }));

	return args.map((arg) => {
		const [scenario, mode = defaultMode] = arg.split(":");

		if (!RUNNERS[scenario]) {
			throw new Error(`Unknown scenario ${JSON.stringify(scenario)}; choose from ${Object.keys(RUNNERS).join(", ")}.`);
		}

		if (!MODES.has(mode)) throw new Error(`Scenario ${scenario} runs in on or off, not ${JSON.stringify(mode)}.`);

		return { scenario, mode };
	});
}

const runs = selectedRuns(process.env.PI_SUBAGENT_DISABLE_MESSAGING === "1" ? "off" : "on");

dropInheritedIdentity(process.env);

const ctx = setup("tree-message");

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
		};

		for (const dir of [workDir, files.markers, files.sessionDir]) mkdirSync(dir, { recursive: true });
		markerDirs.push(files.markers);
		console.log(`\n== ${label} ==`);
		const checks = createChecks(label);
		const startedAt = Date.now();
		let result = { summary: {}, sessions: {}, treeDir: undefined };

		try {
			// Scenarios share one config root and run one after another.
			// oxlint-disable-next-line no-await-in-loop
			result = await RUNNERS[scenario](ctx, files, checks, mode === "off");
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
			classification: result.summary.classification ?? null,
		};

		rows.push(row);

		const evidence = saveEvidence(
			label,
			{ ...row, ...result.summary, checks: checks.results },
			result.sessions,
			files.markers,
		);

		if (evidence && result.treeDir && existsSync(result.treeDir)) {
			cpSync(result.treeDir, join(evidence, "tree"), { recursive: true });
		}

		console.log(`  classification: ${JSON.stringify(row.classification)}`);
		console.log(`  ${row.outcome.toUpperCase()} ${label} in ${seconds} s${evidence ? `; evidence ${evidence}` : ""}`);
	}
} finally {
	killLeftovers(registry, markerDirs);
	ctx.cleanup();
}

if (process.env[EVIDENCE_ENV]) {
	writeFileSync(
		join(process.env[EVIDENCE_ENV], "runs.json"),
		`${JSON.stringify({ model: ctx.model, rows }, null, 2)}\n`,
		"utf8",
	);
}

console.log("\nscenario | mode | outcome | seconds");

for (const row of rows) console.log(`${row.scenario} | ${row.mode} | ${row.outcome} | ${row.seconds}`);

if (rows.some((row) => row.outcome !== "pass")) process.exitCode = 1;
