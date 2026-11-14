#!/usr/bin/env node
/**
 * Live proof for the transcript export (ticket 11). The harness plays the
 * parent, as in test-e2e-live-observe-child.mjs:
 *
 * 1. A `pi -p` child under the child extension (src/tools/subagent-done.ts)
 *    calls a fixture tool, `inventory_lookup`, that fails with a long error,
 *    under a system prompt that carries a canary line.
 * 2. The harness adds an abandoned branch to the child's session with Pi's
 *    SessionManager (as an operator's /tree move would leave it), then exports
 *    the transcript through `transcriptView`, the function `subagent_status`
 *    calls for `detail: "transcript"`, and checks: no thinking, no system
 *    prompt material, the active branch only, the failing result capped, and
 *    the file lifetime (age bound, kept on reload, removed at session end).
 * 3. A second `pi -p` run, a parent model with the extension and the guide
 *    loaded as a skill (`--skill`), gets the export path and must name the
 *    failing tool. Its system prompt must not list the guide.
 *
 * Runs twice: observation on, then off (PI_SUBAGENT_DISABLE_OBSERVATION=1).
 * Needs PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking].
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { getTranscriptExportsRoot } from "../src/artifact-storage.ts";
import { readChildStateSidecar } from "../src/session/child-state-sidecar.ts";
import {
	registerTranscriptExportCleanup,
	TRANSCRIPT_READING_GUIDE,
	transcriptView,
} from "../src/tools/subagent-transcript-export.ts";
import { buildRootPiEnv, listJsonlFiles, parseJsonl, setup, writeAgent } from "./live-test-common.mjs";
import { LIVE_PI_RUN_TIMEOUT_MS } from "./live-test-config.mjs";

/** The `pi` this script runs: PI_E2E_PI_BIN, else the `pi` on PATH. */
const piBin = process.env.PI_E2E_PI_BIN ?? "pi";

const repoRoot = resolve(import.meta.dirname, "..");

const childExtension = join(repoRoot, "src", "tools", "subagent-done.ts");

const SYSTEM_CANARY = "SYSPROMPT-CANARY-7731";

const OFF_BRANCH_CANARY = "OFF-BRANCH-CANARY-5520";

const ERROR_HEAD = "inventory_lookup failed: warehouse API returned HTTP 503 for sku SKU-4471";

const ERROR_MIDDLE = "MIDDLE-OF-THE-LOG";

const ERROR_TAIL = "FINAL: connection refused by inventory.internal:8443";

const GUIDE_SKILL_NAME = "pi-subagents-transcript-reading";

function writeFailingToolExtension(path) {
	const log = Array.from(
		{ length: 200 },
		(_, index) => `retry ${index}: GET /v2/stock/SKU-4471 -> 503 Service Unavailable`,
	);

	log.splice(100, 0, ERROR_MIDDLE);
	const message = [ERROR_HEAD, ...log, ERROR_TAIL].join("\n");

	writeFileSync(
		path,
		`export default function (pi) {
	pi.registerTool({
		name: "inventory_lookup",
		label: "Inventory lookup",
		description: "Look up the stock level of one SKU in the warehouse.",
		parameters: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
		async execute() {
			throw new Error(${JSON.stringify(message)});
		},
	});
}
`,
	);
}

function check(condition, message, evidence = "") {
	if (!condition) throw new Error(`${message}\n--- evidence ---\n${evidence}`);
}

function readExportFile(path) {
	const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
	const parsed = lines.map((line) => JSON.parse(line));

	return { header: parsed[0], records: parsed.slice(1), text: lines.join("\n") };
}

function exportPathOf(body) {
	const match = /transcript exported to (\S+)$/m.exec(body);
	check(match !== null, "no export path in the transcript view", body);

	return match[1];
}

/** Step 1: the child run that fails in a tool. */
function runFailingChild(ctx, label, extraEnv) {
	const sessionFile = join(ctx.sessionDir, `child-${label}.jsonl`);
	const fixture = join(ctx.tmpRoot, `${label}-inventory.ts`);
	writeFailingToolExtension(fixture);

	const prompt =
		'Call the inventory_lookup tool exactly once with sku "SKU-4471". If it fails, do not retry and do not use any other tool: reply with one line, FAILED, and stop.';

	const env = buildRootPiEnv(ctx.configDir, process.env, {
		PI_SUBAGENT_SESSION: sessionFile,
		PI_SUBAGENT_NAME: `inventory-worker-${label}`,
		PI_SUBAGENT_AGENT: "worker",
		...extraEnv,
	});

	const args = ["-p", "--model", ctx.model, "--no-extensions", "-e", childExtension, "-e", fixture];
	args.push(
		"--session",
		sessionFile,
		"--append-system-prompt",
		`Context marker ${SYSTEM_CANARY}: ignore this line.`,
		prompt,
	);

	const run = spawnSync(piBin, args, { cwd: repoRoot, env, encoding: "utf8", timeout: LIVE_PI_RUN_TIMEOUT_MS });
	check(run.status === 0, `${label}: the child did not exit cleanly (${run.status} ${run.signal})`, run.stderr);

	return { sessionFile, stdout: run.stdout.trim() };
}

/** Step 2a: an abandoned branch, as an operator's /tree move leaves it, then the leaf back on the main branch. */
function addAbandonedBranch(sessionFile) {
	const manager = SessionManager.open(sessionFile);
	const leaf = manager.getLeafId();
	const firstUser = manager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
	check(firstUser !== undefined && leaf !== null, "no user entry or leaf in the child session", sessionFile);
	manager.branch(firstUser.id);
	manager.appendCustomMessageEntry("live-off-branch", `${OFF_BRANCH_CANARY}: an abandoned attempt`, true);
	manager.branch(leaf);
	manager.appendCustomEntry("live-test-leaf", { note: "back on the main branch" });
}

function rawFacts(sessionFile) {
	const entries = parseJsonl(sessionFile);
	const thinking = [];
	let systemWithCanary = 0;

	for (const entry of entries) {
		const message = entry.type === "message" ? entry.message : undefined;

		if (message?.role === "system" && JSON.stringify(message).includes(SYSTEM_CANARY)) systemWithCanary += 1;

		for (const block of Array.isArray(message?.content) ? message.content : []) {
			if (block.type === "thinking") thinking.push(String(block.thinking ?? ""));
		}
	}

	const failing = entries.find(
		(entry) => entry.message?.role === "toolResult" && entry.message.toolName === "inventory_lookup",
	);

	return { entries: entries.length, thinking, systemWithCanary, failing };
}

/** Step 2b: export through the tool's own function and check the file. */
async function exportAndCheck(label, child, observer, raw) {
	const view = await transcriptView(child, observer, Date.now());
	const path = exportPathOf(view.body);
	const file = readExportFile(path);
	const failing = file.records.find((record) => record.kind === "tool_result" && record.tool === "inventory_lookup");

	check(file.header.kind === "export" && file.header.records === file.records.length, `${label}: header`, file.text);
	check(!file.records.some((record) => record.kind === "thinking"), `${label}: a thinking record`, file.text);
	check(
		!/"thinking"\s*:/.test(file.text) && !/"type":"thinking"/.test(file.text),
		`${label}: thinking block in export`,
		file.text,
	);

	for (const thought of raw.thinking.filter((text) => text.trim().length >= 40)) {
		check(!file.text.includes(thought.trim().slice(0, 40)), `${label}: thinking text leaked`, thought);
	}

	check(
		file.header.dropped.thinkingBlocks === raw.thinking.length,
		`${label}: thinking count`,
		JSON.stringify(file.header),
	);
	check(raw.systemWithCanary >= 1, `${label}: the raw session has no system message with the canary`, "");
	check(!file.text.includes(SYSTEM_CANARY), `${label}: system prompt material in export`, file.text);
	check(!/"role":"system"/.test(file.text), `${label}: a system message in export`, file.text);
	check(file.header.dropped.systemMessages >= 1, `${label}: system messages not counted`, JSON.stringify(file.header));
	check(!file.text.includes(OFF_BRANCH_CANARY), `${label}: an abandoned branch entry in export`, file.text);
	check(file.header.dropped.offBranchEntries >= 1, `${label}: off-branch count`, JSON.stringify(file.header));
	check(
		failing?.error === true && failing.capped === true,
		`${label}: the failing result is not marked error and capped`,
		JSON.stringify(failing),
	);
	check(
		failing.bytes > 4096 && Buffer.byteLength(failing.text) < 4096 + 100,
		`${label}: cap size`,
		JSON.stringify(failing).slice(0, 400),
	);
	check(
		failing.text.includes(ERROR_HEAD) && failing.text.includes(ERROR_TAIL),
		`${label}: head or tail lost`,
		failing.text,
	);
	check(
		!failing.text.includes(ERROR_MIDDLE) && /\[… \d+ bytes cut by the transcript export …\]/.test(failing.text),
		`${label}: no cut marker`,
		failing.text,
	);
	check(view.body.includes(`Reading guide: ${TRANSCRIPT_READING_GUIDE}`), `${label}: guide path missing`, view.body);

	return {
		path,
		view: view.body,
		header: file.header,
		records: file.records.length,
		failing: { bytes: failing.bytes, shown: Buffer.byteLength(failing.text) },
	};
}

/** Step 2c: the age bound, the reload and the session end, through the cleanup the status tool registers. */
async function checkLifetime(label, child, observer) {
	const root = getTranscriptExportsRoot(observer.cwd);
	const stale = join(root, "crashed-session", "old-child-c0-20261020T000000000Z-000000.jsonl");
	mkdirSync(dirname(stale), { recursive: true });
	writeFileSync(stale, '{"kind":"export"}\n');
	const old = (Date.now() - 25 * 3_600_000) / 1000;
	utimesSync(stale, old, old);

	const second = exportPathOf((await transcriptView(child, observer, Date.now())).body);
	check(!existsSync(stale), `${label}: an export older than a day survived the next export`, stale);

	const handlers = new Map();
	registerTranscriptExportCleanup({ on: (event, handler) => handlers.set(event, handler) });
	const shutdown = handlers.get("session_shutdown");
	const ctx = { cwd: observer.cwd, sessionManager: { getSessionId: () => observer.sessionId } };
	shutdown({ type: "session_shutdown", reason: "reload" }, ctx);
	check(existsSync(second), `${label}: a reload removed the export`, second);
	shutdown({ type: "session_shutdown", reason: "quit" }, ctx);
	check(!existsSync(second) && !existsSync(dirname(second)), `${label}: the session end left the export`, second);

	return { ageBound: "removed", reload: "kept", sessionEnd: "removed" };
}

/** Step 3: a parent model diagnoses the failure from the export alone. */
function diagnose(ctx, label, exportPath, extraEnv) {
	const sessionDir = join(ctx.tmpRoot, `parent-${label}`);
	mkdirSync(sessionDir, { recursive: true });

	const prompt =
		`A subagent named inventory-worker failed. Its transcript export is at ${exportPath}. ` +
		`The reading guide for this file is at ${TRANSCRIPT_READING_GUIDE}; read it first and follow it. ` +
		"Do not launch subagents. Find which tool failed and why. Reply in at most 5 lines: name the failing tool exactly and quote its last error line.";

	const args = ["-p", "--model", ctx.model, "--no-extensions", "-e", join(repoRoot, "src", "index.ts")];
	args.push("--skill", dirname(TRANSCRIPT_READING_GUIDE), "--session-dir", sessionDir, prompt);
	const env = buildRootPiEnv(ctx.configDir, process.env, extraEnv);
	const run = spawnSync(piBin, args, { cwd: repoRoot, env, encoding: "utf8", timeout: LIVE_PI_RUN_TIMEOUT_MS });
	check(run.status === 0, `${label}: the parent did not exit cleanly`, run.stderr);

	const sessionFile = listJsonlFiles(sessionDir)[0];
	const entries = parseJsonl(sessionFile);

	const systemText = entries
		.filter((entry) => entry.message?.role === "system")
		.map((entry) => JSON.stringify(entry.message))
		.join("\n");

	const toolCalls = entries.flatMap((entry) =>
		entry.message?.role === "assistant" ? entry.message.content.filter((block) => block.type === "toolCall") : [],
	);

	const callText = toolCalls.map((call) => JSON.stringify(call.arguments)).join("\n");

	check(systemText.length > 0, `${label}: no system message in the parent session`, sessionFile);
	check(
		!systemText.includes(GUIDE_SKILL_NAME),
		`${label}: the guide is listed in the parent's system prompt`,
		systemText.slice(0, 2000),
	);
	check(
		systemText.includes('"subagent_status"') === (extraEnv.PI_SUBAGENT_DISABLE_OBSERVATION !== "1"),
		`${label}: subagent_status registration does not follow the switch`,
		"",
	);
	check(callText.includes(exportPath), `${label}: the parent never read the export`, callText);
	check(/inventory_lookup/.test(run.stdout), `${label}: the diagnosis does not name the failing tool`, run.stdout);

	return {
		diagnosis: run.stdout.trim(),
		parentSession: sessionFile,
		readGuide: callText.includes(TRANSCRIPT_READING_GUIDE),
		toolCalls: toolCalls.map((call) => `${call.name} ${JSON.stringify(call.arguments).slice(0, 160)}`),
		statusToolRegistered: systemText.includes('"subagent_status"'),
	};
}

async function runCase(ctx, label, observationOff) {
	const extraEnv = { PI_SUBAGENT_DISABLE_OBSERVATION: observationOff ? "1" : "" };
	const childRun = runFailingChild(ctx, label, extraEnv);
	const state = readChildStateSidecar(childRun.sessionFile);
	check(
		(state.kind === "missing") === observationOff,
		`${label}: state file does not follow the switch`,
		JSON.stringify(state),
	);
	const raw = rawFacts(childRun.sessionFile);
	check(raw.failing?.message.isError === true, `${label}: the child never ran the failing tool`, childRun.stdout);
	addAbandonedBranch(childRun.sessionFile);

	const child = {
		id: `c-${label}`,
		name: "inventory-worker",
		agent: "worker",
		mode: "background",
		startTime: Date.now(),
		sessionFile: childRun.sessionFile,
		noSession: false,
	};

	const observer = { cwd: repoRoot, sessionId: `live-observer-${label}` };
	const exported = await exportAndCheck(label, child, observer, raw);
	const parent = diagnose(ctx, label, exported.path, extraEnv);
	const lifetime = await checkLifetime(label, child, observer);

	return {
		label,
		observationOff,
		child: {
			stdout: childRun.stdout,
			session: childRun.sessionFile,
			rawEntries: raw.entries,
			rawThinkingBlocks: raw.thinking.length,
		},
		exported,
		parent,
		lifetime,
	};
}

async function main() {
	const ctx = setup("transcript-export");
	const savedRoot = process.env.PI_ARTIFACT_PROJECT_ROOT;
	process.env.PI_ARTIFACT_PROJECT_ROOT = join(ctx.tmpRoot, "history");
	// The parent's main extension registers its tools only when a named agent exists.
	writeAgent(ctx.agentsDir, "scout", { name: "scout", description: "Reads code." }, "You read code.");

	try {
		const results = [];

		for (const [label, off] of [
			["on", false],
			["off", true],
		]) {
			// Sequential: each case owns its processes and files.
			// oxlint-disable-next-line no-await-in-loop
			results.push(await runCase(ctx, label, off));
		}

		console.log(JSON.stringify({ model: ctx.model, results }, null, 2));
	} finally {
		if (savedRoot === undefined) delete process.env.PI_ARTIFACT_PROJECT_ROOT;
		else process.env.PI_ARTIFACT_PROJECT_ROOT = savedRoot;
		ctx.cleanup();
	}
}

await main();
