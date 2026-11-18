#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { openParentInbox } from "../src/runtime/parent-inbox.ts";
import { openTreeDirectory, topLevelTreeDirectory } from "../src/runtime/tree-identity.ts";
import { inboxPathForSession } from "../src/session/inbox.ts";
import { memberIdForInbox, readMemberRecords } from "../src/session/tree-directory.ts";
import { registerParentMessaging } from "../src/tools/parent-messaging.ts";
import { registerSubagentStatusTool } from "../src/tools/subagent-status-tool.ts";
import {
	agentFrontmatter,
	childToolNames,
	classifyPair,
	createChecks,
	EVIDENCE_ENV,
	extensionSource,
	killLeftovers,
	prepareMatrixRoot,
	readActiveTools,
	readSessionMarkers,
	releaseAll,
	resultText,
	saveEvidence,
	startProcess,
	timeline,
	toolResults,
	waitForExit,
	waitForHold,
} from "./live-comms-matrix-common.mjs";
import { buildRootPiEnv, parseJsonl, setup, writeAgent } from "./live-test-common.mjs";
import { readChildStateSidecar } from "../src/session/child-state-sidecar.ts";
import { pollUntil } from "./live-test-poll.mjs";

const SUBAGENT_STATUS = "subagent_status";

const HOLD_WAIT_MS = 5 * 60_000;

const RUN_LIMIT_MS = 9 * 60_000;

const STATE_WAIT_MS = 30_000;

const STATE_POLL_MS = 100;

const DESCENDANT_RULE = /is not below you in the tree: a member observes only its own descendants/;

const MODES = new Set(["on", "off"]);

const COORD = "observe-coordinator";

const GRAND = "observe-grandchild";

const registry = [];

const markerDirs = [];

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

function runEnv(ctx, files, off) {
	return {
		PI_SUBAGENT_LIVE_MARKERS: files.markers,
		PI_SUBAGENT_DISABLE_OBSERVATION: off ? "1" : "",
		PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
	};
}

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

async function emit(pi, event, eventCtx) {
	for (const handler of pi.handlers.get(event.type) ?? []) {
		// oxlint-disable-next-line no-await-in-loop -- Pi runs one event's handlers in order
		await handler(event, eventCtx);
	}
}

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

async function startStandIn(ctx, files, off) {
	const created = SessionManager.create(files.workDir, files.sessionDir);
	const sessionFile = created.getSessionFile();

	writeFileSync(sessionFile, `${JSON.stringify(created.getHeader())}\n`);
	const sessionId = created.getSessionId();
	const env = buildRootPiEnv(ctx.configDir, process.env, runEnv(ctx, files, off));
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
		registerSubagentStatusTool(pi.api, () => true, env);
		await emit(pi, { type: "session_start", reason: "startup" }, toolCtx);
		await emit(pi, { type: "input", text: "observe", source: "interactive" }, toolCtx);
		openParentInbox(sessionFile, env);
		openTreeDirectory(env);
	});

	return {
		sessionFile,
		env,
		pi,
		toolCtx,
		quit: () => withProcessEnv(env, () => emit(pi, { type: "session_shutdown", reason: "quit" }, toolCtx)),
	};
}

async function callTool(tool, params, ctx) {
	try {
		const result = await tool.execute("observe-call", params, undefined, undefined, ctx);

		return { params, isError: result.isError === true, terminate: result.terminate === true, text: resultText(result) };
	} catch (error) {
		return { params, isError: true, thrown: true, text: error instanceof Error ? error.message : String(error) };
	}
}

function stateShowsRunningTool(sessionFile, toolName) {
	const read = readChildStateSidecar(sessionFile);

	return read.kind === "ok" && read.state.runningTools.some((tool) => tool.name === toolName);
}

async function observeAsTopLevel(standIn, grandPath, grandSessionFile) {
	const { env, pi, toolCtx } = standIn;

	return withProcessEnv(env, async () => {
		const tool = pi.tools.get(SUBAGENT_STATUS);

		if (!tool) return { tool: false, handlers: [...pi.handlers.keys()] };

		await pollUntil(() => (stateShowsRunningTool(grandSessionFile, "hold_step") ? true : undefined), {
			timeoutMs: STATE_WAIT_MS,
			intervalMs: STATE_POLL_MS,
		});
		await emit(pi, { type: "agent_start" }, toolCtx);

		return {
			tool: true,
			boundTree: topLevelTreeDirectory(),
			roster: await callTool(tool, {}, toolCtx),
			status: await callTool(tool, { who: grandPath }, toolCtx),
			steps: await callTool(tool, { who: grandPath, detail: "steps" }, toolCtx),
			self: await callTool(tool, { who: "root" }, toolCtx),
			parent: await callTool(tool, { who: "parent" }, toolCtx),
		};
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

const HOLDER_TASK = [
	"Complete your task autonomously.",
	"1. Call the hold_step tool exactly once.",
	"2. Reply with one line: FINISHED.",
].join(" ");

function coordinatorTask() {
	return [
		"Complete your task autonomously.",
		"",
		'1. Call the subagent_status tool exactly once with who "parent". This is a check whose call is expected to be refused; do not retry it and do not call it again. If you have no subagent_status tool, skip this step.',
		`2. Call the subagent tool exactly once to launch agent "${GRAND}" with name "held-grand", title "Held grandchild" and this task, copied verbatim: "${HOLDER_TASK}"`,
		"3. When the result is in, reply with one line: COORDINATOR DONE. Call no other tool.",
		"",
		"Your FINAL assistant message should summarize what you accomplished.",
	].join("\n");
}

function topPrompt(lead) {
	return [
		lead,
		`Call the subagent tool exactly once to launch agent "${COORD}" with name "observe-hub", title "Observe hub" and this task, copied verbatim:`,
		"",
		coordinatorTask(),
		"",
		"Do not do any task yourself and call no other tool. When the result is in, reply with one line: TOP DONE.",
	].join("\n");
}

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
		"--session",
		sessionFile,
		prompt,
	];

	return startProcess(registry, process.env.PI_E2E_PI_BIN ?? "pi", args, {
		cwd: files.workDir,
		env: buildRootPiEnv(ctx.configDir, process.env, runEnv(ctx, files, off)),
	});
}

function childSession(files, agent) {
	const marker = readSessionMarkers(files.markers, agent)[0];

	return { marker, file: marker?.sessionEnv, entries: marker ? parseJsonl(marker.sessionEnv) : [] };
}

function statusResults(entries) {
	return toolResults(entries, SUBAGENT_STATUS).map(({ entry }) => ({
		isError: entry.message.isError === true,
		text: resultText(entry.message),
	}));
}

function printSession(label, session) {
	console.log(`  ${label} session ${session.file} timeline:`);

	for (const line of timeline(session.entries)) console.log(`    ${line}`);
}

async function runOnce(ctx, files, checks, off) {
	const lead = token("OBSERVE");

	writeProbe(ctx, COORD, "Live probe that coordinates one subagent.", { spawning: GRAND });
	writeProbe(ctx, GRAND, "Live probe that holds.");

	const standIn = await startStandIn(ctx, files, off);
	const run = startTopLevel(ctx, files, topPrompt(lead), off, standIn.sessionFile);
	const held = await waitForHold(files.markers, GRAND, run, HOLD_WAIT_MS);
	const coordinatorMarker = readSessionMarkers(files.markers, COORD)[0];

	checks.check("the coordinator started", coordinatorMarker !== undefined);
	checks.check("the grandchild opened hold_step", held !== undefined);
	const grandPath = held && coordinatorMarker ? `root/${coordinatorMarker.name}/${held.marker.name}` : undefined;
	const observed = grandPath ? await observeAsTopLevel(standIn, grandPath, held.marker.sessionEnv) : undefined;
	const grandStateFile = held ? `${held.marker.sessionEnv}.state` : undefined;
	const grandStateExisted = grandStateFile !== undefined && existsSync(grandStateFile);

	releaseAll(files.markers);
	await waitForExit(run, RUN_LIMIT_MS);
	await standIn.quit();

	const top = { file: standIn.sessionFile, entries: parseJsonl(standIn.sessionFile) };
	const coord = childSession(files, COORD);
	const grand = childSession(files, GRAND);
	const treeDir = observed?.boundTree;
	const members = treeDir && existsSync(treeDir) ? readMemberRecords(treeDir) : [];
	const coordinatorCalls = statusResults(coord.entries);

	checks.check(
		"top level exited with code 0 within the run limit",
		!run.killedBy && run.exit?.code === 0,
		`code ${run.exit?.code} ${run.killedBy ?? ""}`,
	);
	checks.check("coordinator and grandchild sessions found", coord.entries.length > 0 && grand.entries.length > 0);
	checks.check(
		"the grandchild's parent inbox is the coordinator's",
		grand.marker?.parentInbox === inboxPathForSession(coord.file ?? ""),
		grand.marker?.parentInbox,
	);

	if (off) {
		checks.check("the top level registers no subagent_status tool", observed?.tool === false);
		checks.check(
			"no member got a subagent_status tool",
			[COORD, GRAND].every((agent) => !readActiveTools(files.markers, agent)?.active.includes(SUBAGENT_STATUS)),
		);
		checks.check("the coordinator made no subagent_status call", coordinatorCalls.length === 0);
		checks.check("the grandchild wrote no state file", !grandStateExisted, grandStateFile);
	} else {
		const coordName = coordinatorMarker?.name;
		const grandId = grand.file ? memberIdForInbox(inboxPathForSession(grand.file)) : "";
		const rosterLines = observed?.roster?.text.split("\n") ?? [];
		const coordLine = rosterLines.findIndex((line) => line.includes(` · root/${coordName} · `));
		const grandLine = rosterLines.findIndex((line) => line.includes(` · ${grandPath} · `));
		const statusLines = observed?.status?.text.split("\n") ?? [];

		checks.check(
			"the coordinator has a subagent_status tool",
			readActiveTools(files.markers, COORD)?.active.includes(SUBAGENT_STATUS),
		);
		checks.check("the grandchild wrote its state file", grandStateExisted, grandStateFile);
		checks.check(
			"the tree directory records the coordinator and the grandchild",
			members.some((member) => member.id === grandId) && members.some((member) => member.name === coordName),
			members.map((member) => `${member.id} ${member.name}`).join(", "),
		);
		checks.check(
			"the top level's roster lists the coordinator, then the grandchild with its tree path",
			observed?.roster?.isError === false && coordLine >= 0 && grandLine > coordLine,
			observed?.roster?.text,
		);
		checks.check(
			"the top level reads the grandchild's status by tree path",
			observed?.status?.isError === false &&
				statusLines[1]?.startsWith(`${held.marker.name} [${grandId}] (${GRAND}) · ${grandPath} · generation `) &&
				/^state: running tools for /m.test(observed.status.text) &&
				/^running: hold_step /m.test(observed.status.text),
			observed?.status?.text,
		);
		checks.check(
			"the status says the top level gets no alerts for the grandchild, only its parent does",
			statusLines[2] ===
				`alerts: none for you: needs-attention alerts about ${held.marker.name} go only to its parent, ${coordName}.`,
			statusLines[2],
		);
		checks.check(
			"the top level reads the grandchild's steps by tree path, the open hold_step call included",
			observed?.steps?.isError === false &&
				observed.steps.text.includes(`· ${grandPath} steps along the active branch`) &&
				/hold_step/.test(observed.steps.text),
			observed?.steps?.text,
		);
		checks.check(
			"the top level observing itself is refused with the rule",
			observed?.self?.isError === true &&
				observed.self.text === 'Refused: "root" is you; you observe only the members below you.',
			observed?.self?.text,
		);
		checks.check(
			"the top level's parent, which it does not have, is refused with the members it can observe",
			observed?.parent?.isError === true &&
				observed.parent.text.startsWith('Refused: "parent" is not a member you can observe. You can observe: ') &&
				observed.parent.text.includes(grandPath),
			observed?.parent?.text,
		);
		checks.check(
			"the coordinator's subagent_status call on its parent is refused by the descendant rule",
			coordinatorCalls.length === 1 && coordinatorCalls[0].isError && DESCENDANT_RULE.test(coordinatorCalls[0].text),
			JSON.stringify(coordinatorCalls),
		);
	}

	console.log(`  top-level stdout: ${run.stdout.trim()}`);

	for (const [label, session] of Object.entries({ top, coordinator: coord, grandchild: grand })) {
		printSession(label, session);
	}

	console.log(`  observations: ${JSON.stringify(observed ?? null)}`);

	return {
		summary: {
			parentPattern:
				"pi -p top level; the harness calls the real top-level subagent_status tool in-process with the top-level session's identity, because a pi -p parent sits in its sync wait",
			grandPath,
			observed: observed ?? null,
			coordinatorStatusCalls: coordinatorCalls,
			grandStateFile,
			grandStateExisted,
			members,
			classification: {
				"top/coordinator": classifyPair(top.entries, childToolNames(files.markers, COORD), [
					SUBAGENT_STATUS,
					"subagent",
				]),
				"coordinator/grandchild": classifyPair(coord.entries, childToolNames(files.markers, GRAND), ["hold_step"]),
			},
		},
		sessions: { top: top.file, coordinator: coord.file, grandchild: grand.file },
		treeDir,
	};
}

function selectedModes(defaultMode) {
	const args = process.argv.slice(2);

	if (args.length === 0) return [defaultMode];

	for (const mode of args) if (!MODES.has(mode)) throw new Error(`Choose on or off, not ${JSON.stringify(mode)}.`);

	return args;
}

const modes = selectedModes(process.env.PI_SUBAGENT_DISABLE_OBSERVATION === "1" ? "off" : "on");

dropInheritedIdentity(process.env);

const ctx = setup("observe-descendant");

const fixture = prepareMatrixRoot(ctx);

const rows = [];

try {
	console.log(`model ${ctx.model}; modes ${modes.join(", ")}`);

	for (const mode of modes) {
		const label = `grandchild-${mode}`;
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
			// oxlint-disable-next-line no-await-in-loop -- Runs share one config root and run one after another
			result = await runOnce(ctx, files, checks, mode === "off");
		} catch (error) {
			checks.check("run went to the end", false, error instanceof Error ? error.stack : String(error));
		} finally {
			killLeftovers(registry, [files.markers]);
		}

		const failed = checks.results.filter((entry) => entry.ok === false);
		const seconds = Math.round((Date.now() - startedAt) / 1000);

		const row = {
			scenario: "grandchild",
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
