#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { readBoardProgress } from "../src/swarm/swarm-board.ts";
import { getSessionHeader, listJsonlFiles, parseJsonl, runPi, setup, writeAgent } from "./live-test-common.mjs";
import { splitLiveTestModel } from "./live-test-config.mjs";
import { SWARM_FIXTURE_FILES, SWARM_FIXTURE_TASK } from "./live-swarm.fixture.mjs";

const WORKER = "swarm-worker";

const SWARM_STATE_TYPE = "pi-subagents:swarm";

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

function writeFixtureRepository(dir) {
	for (const [file, text] of Object.entries(SWARM_FIXTURE_FILES)) {
		mkdirSync(dirname(join(dir, file)), { recursive: true });
		writeFileSync(join(dir, file), text);
	}

	const git = (args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
	git(["init", "--quiet", "--initial-branch=main"]);
	git(["add", "-A"]);
	git([
		"-c",
		"user.name=fixture",
		"-c",
		"user.email=fixture@localhost",
		"commit",
		"--quiet",
		"--no-gpg-sign",
		"-m",
		"base",
	]);
}

function writeWorker(ctx) {
	const { model, thinking } = splitLiveTestModel(ctx.model);

	writeAgent(
		ctx.agentsDir,
		WORKER,
		{
			name: WORKER,
			description: "Implements the module its task names in this checkout and runs that module's tests.",
			model,
			thinking,
			mode: "background",
			"auto-exit": "true",
			tools: "read, bash, edit, write",
		},
		"You implement one module in the current checkout. Touch only the files your task names, and run the check it names.",
	);
}

function fullCheck(dir) {
	const run = spawnSync(process.execPath, ["--test", "src/"], { cwd: dir, encoding: "utf8" });

	return { passed: run.status === 0, summary: `${run.stdout}${run.stderr}`.match(/^ℹ (tests|pass|fail) \d+$/gm) ?? [] };
}

function testFilesUnchanged(dir) {
	return spawnSync("git", ["diff", "--quiet", "HEAD", "--", "src/*.test.mjs"], { cwd: dir }).status === 0;
}

function findLeadSession(sessionDir) {
	if (!existsSync(sessionDir)) return undefined;

	return listJsonlFiles(sessionDir).find((file) => {
		const header = getSessionHeader(parseJsonl(file));

		return header !== undefined && !header.parentSession;
	});
}

function assistantToolCalls(events) {
	return events
		.filter((event) => event.type === "message" && event.message?.role === "assistant")
		.map((event) => (event.message.content ?? []).filter((part) => part.type === "toolCall"));
}

function toolResultsById(events) {
	return new Map(
		events
			.filter((event) => event.type === "message" && event.message?.role === "toolResult")
			.map((event) => [event.message.toolCallId, event.message]),
	);
}

function resultText(result) {
	return (result.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
}

function childCountOf(call) {
	return Array.isArray(call.arguments?.children) ? call.arguments.children.length : 1;
}

function launches(events) {
	const results = toolResultsById(events);

	const succeeded = (call) => {
		const result = results.get(call.id);

		return result !== undefined && result.isError !== true && !resultText(result).startsWith("Error");
	};

	const subagentCallsPerMessage = assistantToolCalls(events)
		.map((calls) => calls.filter((call) => call.name === "subagent"))
		.filter((calls) => calls.length > 0);

	const rejected = subagentCallsPerMessage
		.flat()
		.filter((call) => !succeeded(call))
		.map((call) => ({ id: call.id, children: childCountOf(call) }));

	const childrenPerCall = subagentCallsPerMessage.flat().filter(succeeded).map(childCountOf);

	const childrenPerMessage = subagentCallsPerMessage
		.map((calls) => calls.filter(succeeded).reduce((sum, call) => sum + childCountOf(call), 0))
		.filter((count) => count > 0);

	return {
		children: childrenPerCall.reduce((sum, count) => sum + count, 0),
		widestCall: Math.max(0, ...childrenPerCall),
		childrenPerMessage,
		rejected,
	};
}

function childSessionFiles(sessionDir) {
	if (!existsSync(sessionDir)) return [];

	return listJsonlFiles(sessionDir).filter((file) => Boolean(getSessionHeader(parseJsonl(file))?.parentSession));
}

function boardFileOf(events) {
	const instructions = events.find(
		(event) => event.type === "custom_message" && event.customType === "pi-subagents:swarm-instructions",
	);

	return instructions?.details?.boardFile;
}

function lastSwarmState(events) {
	return events.findLast((event) => event.type === "custom" && event.customType === SWARM_STATE_TYPE)?.data;
}

function boardWrites(events, boardFile) {
	const calls = assistantToolCalls(events).flat();
	const onBoard = (call) => String(call.arguments?.path ?? "").endsWith(boardFile);

	const shellWrites = calls.filter((call) => {
		const command = call.name === "bash" ? String(call.arguments?.command ?? "") : "";

		return command.includes(boardFile) && /(>|\btee\b|\bsed\s+-i)/.test(command);
	});

	return {
		edits: calls.filter((call) => call.name === "edit" && onBoard(call)).length,
		writes: calls.filter((call) => call.name === "write" && onBoard(call)).length,
		shell: shellWrites.length,
	};
}

function childReplies(events) {
	return events
		.filter((event) => event.type === "custom_message" && event.customType === "subagent_result")
		.map((event) => {
			const text = Array.isArray(event.content)
				? event.content.map((part) => (part.type === "text" ? part.text : "")).join("")
				: String(event.content ?? "");

			return { name: event.details?.name ?? "(unnamed)", length: text.length };
		});
}

function leadUsage(events) {
	const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

	for (const event of events) {
		const usage = event.type === "message" && event.message?.role === "assistant" ? event.message.usage : undefined;

		if (!usage) continue;
		total.input += usage.input ?? 0;
		total.output += usage.output ?? 0;
		total.cacheRead += usage.cacheRead ?? 0;
		total.cacheWrite += usage.cacheWrite ?? 0;
		total.cost += usage.cost?.total ?? 0;
	}

	return total;
}

dropInheritedIdentity(process.env);

const ctx = setup("swarm", { syntheticParent: true });
let failed = false;

try {
	writeFixtureRepository(ctx.parentCwd);
	writeWorker(ctx);
	console.log(`model ${ctx.model}`);

	let stdout = "";

	try {
		stdout = runPi(ctx, `/swarm ${SWARM_FIXTURE_TASK}`);
	} catch (error) {
		failed = true;
		stdout = String(error?.stdout ?? "");
		console.log(`pi failed: ${String(error?.message ?? error).slice(0, 500)}`);
	}

	const leadFile = findLeadSession(ctx.sessionDir);
	const events = leadFile ? parseJsonl(leadFile) : [];
	const { children, widestCall, childrenPerMessage, rejected } = launches(events);
	const childSessions = childSessionFiles(ctx.sessionDir).length;
	const boardFile = boardFileOf(events);
	const progress = boardFile ? readBoardProgress(boardFile) : { parsed: false, reason: "no board" };
	const state = lastSwarmState(events);
	const check = fullCheck(ctx.parentCwd);
	const testsKept = testFilesUnchanged(ctx.parentCwd);
	const usage = leadUsage(events);

	console.log(`lead session: ${leadFile ?? "(not found)"}`);
	const boardInCache = boardFile?.startsWith(join(ctx.configDir, "cache", "pi-subagents") + "/") === true;

	console.log(`board: ${boardFile ?? "(no swarm instructions in the lead session)"}`);
	console.log(`board in Pi's cache folder of the config root: ${boardInCache}`);
	console.log(`full check (node --test src/): ${check.passed ? "passes" : "fails"} ${check.summary.join(", ")}`);
	console.log(`test files unchanged: ${testsKept}`);
	console.log(
		`children launched: ${children}; widest subagent call: ${widestCall}; children per message: [${childrenPerMessage.join(", ")}]`,
	);
	console.log(`child session files: ${childSessions}`);
	console.log(
		`rejected subagent calls: ${rejected.length}${rejected.map((call) => ` (${call.id}: ${call.children} child(ren))`).join("")}`,
	);
	console.log(`board progress: ${JSON.stringify(progress)}`);
	console.log(`last swarm state entry: ${JSON.stringify(state)}`);
	console.log(
		`lead tokens: input ${usage.input}, output ${usage.output}, cache read ${usage.cacheRead}, cache write ${usage.cacheWrite}, prompt total ${usage.input + usage.cacheRead + usage.cacheWrite}; cost $${usage.cost.toFixed(4)}`,
	);

	for (const reply of childReplies(events)) console.log(`  child reply: ${reply.name}, ${reply.length} characters`);

	if (boardFile) {
		const writes = boardWrites(events, boardFile);
		console.log(
			`board changes: ${writes.edits} row edit(s), ${writes.writes} whole-file write(s), ${writes.shell} shell redirection(s)`,
		);
	}

	console.log(`lead's last output: ${stdout.trim().slice(-500)}`);

	const passed =
		leadFile !== undefined &&
		boardInCache &&
		check.passed &&
		testsKept &&
		children >= 2 &&
		children === childSessions &&
		widestCall >= 2 &&
		progress.parsed &&
		progress.finished &&
		state?.active === false;

	if (!passed) failed = true;
} finally {
	ctx.cleanup();
}

console.log(failed ? "FAIL" : "PASS");

if (failed) process.exitCode = 1;
