#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { getSessionHeader, listJsonlFiles, parseJsonl, runPi, setup, writeAgent } from "./live-test-common.mjs";
import { splitLiveTestModel } from "./live-test-config.mjs";

const WORKER = "swarm-worker";

const PIECES = ["alpha", "bravo", "charlie", "delta"];

const EXPECTED_ROWS = PIECES.length + 1;

const FINISHED_STATES = new Set(["done", "dropped"]);

const TASK = [
	"Fix this small repository. Each of src/alpha.txt, src/bravo.txt, src/charlie.txt and src/delta.txt holds one line with TODO;",
	"replace TODO in each file with its own file name in upper case (ALPHA, BRAVO, CHARLIE, DELTA), and change nothing else in it.",
	"After src/alpha.txt and src/bravo.txt are fixed, create src/pair.txt that holds the fixed line of src/alpha.txt, then the fixed line of src/bravo.txt.",
	"The check for each file: cat it.",
].join(" ");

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
	mkdirSync(join(dir, "src"), { recursive: true });

	for (const piece of PIECES) writeFileSync(join(dir, "src", `${piece}.txt`), `${piece}: TODO\n`);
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
			description: "Edits the files its task names in this checkout and checks them.",
			model,
			thinking,
			mode: "background",
			"auto-exit": "true",
			tools: "read, bash, edit, write",
		},
		"You do one small file task in the current checkout. Touch only the files your task names.",
	);
}

function findLeadSession(sessionDir) {
	if (!existsSync(sessionDir)) return undefined;

	return listJsonlFiles(sessionDir).find((file) => {
		const header = getSessionHeader(parseJsonl(file));

		return header !== undefined && !header.parentSession;
	});
}

function launches(events) {
	const calls = events
		.filter((event) => event.type === "message" && event.message?.role === "assistant")
		.map((event) =>
			(event.message.content ?? []).filter((part) => part.type === "toolCall" && part.name === "subagent"),
		)
		.filter((subagentCalls) => subagentCalls.length > 0);

	const children = calls
		.flat()
		.reduce((sum, call) => sum + (Array.isArray(call.arguments?.children) ? call.arguments.children.length : 1), 0);

	return { children, messages: calls.length };
}

function boardFileOf(events) {
	const instructions = events.find(
		(event) => event.type === "custom_message" && event.customType === "pi-subagents:swarm-instructions",
	);

	return instructions?.details?.boardFile;
}

function cellsOf(line) {
	return line
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split("|")
		.map((cell) => cell.trim());
}

function boardRows(boardFile) {
	if (!boardFile || !existsSync(boardFile)) return [];
	const lines = readFileSync(boardFile, "utf8").split("\n");
	const headerIndex = lines.findIndex((line) => line.trim().startsWith("|") && cellsOf(line).includes("State"));

	if (headerIndex === -1) return [];
	const header = cellsOf(lines[headerIndex]);

	return lines
		.slice(headerIndex + 2)
		.filter((line) => line.trim().startsWith("|"))
		.map((line) => {
			const cells = cellsOf(line);

			return {
				task: cells[header.indexOf("Task")] ?? "",
				child: cells[header.indexOf("Child")] ?? "",
				state: (cells[header.indexOf("State")] ?? "").split(/\s+/)[0].toLowerCase(),
			};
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

function fixtureState(dir) {
	const read = (name) =>
		existsSync(join(dir, "src", name)) ? readFileSync(join(dir, "src", name), "utf8").trim() : "(missing)";

	return Object.fromEntries([...PIECES.map((piece) => `${piece}.txt`), "pair.txt"].map((name) => [name, read(name)]));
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
		stdout = runPi(ctx, `/swarm ${TASK}`);
	} catch (error) {
		failed = true;
		stdout = String(error?.stdout ?? "");
		console.log(`pi failed: ${String(error?.message ?? error).slice(0, 500)}`);
	}

	const leadFile = findLeadSession(ctx.sessionDir);
	const events = leadFile ? parseJsonl(leadFile) : [];
	const { children, messages } = launches(events);
	const boardFile = boardFileOf(events);
	const rows = boardRows(boardFile);
	const rowPerTask = rows.length === EXPECTED_ROWS && rows.every((row) => row.child !== "" && row.child !== "-");
	const allFinished = rows.length > 0 && rows.every((row) => FINISHED_STATES.has(row.state));
	const usage = leadUsage(events);

	console.log(`lead session: ${leadFile ?? "(not found)"}`);
	console.log(`board: ${boardFile ?? "(no swarm instructions in the lead session)"}`);
	console.log(`children launched: ${children} in ${messages} message(s)`);
	console.log(
		`board rows: ${rows.length} (expected ${EXPECTED_ROWS}); one row per task with a child name: ${rowPerTask}`,
	);

	for (const row of rows) console.log(`  ${row.state.padEnd(8)} ${row.child.padEnd(24)} ${row.task}`);
	console.log(`every row done or dropped: ${allFinished}`);
	console.log(
		`lead tokens: input ${usage.input}, output ${usage.output}, cache read ${usage.cacheRead}, cache write ${usage.cacheWrite}, prompt total ${usage.input + usage.cacheRead + usage.cacheWrite}; cost $${usage.cost.toFixed(4)}`,
	);
	console.log(`fixture files: ${JSON.stringify(fixtureState(ctx.parentCwd))}`);
	console.log(`lead's last output: ${stdout.trim().slice(-500)}`);

	if (!leadFile || !boardFile || !rowPerTask || !allFinished) failed = true;
} finally {
	ctx.cleanup();
}

console.log(failed ? "FAIL" : "PASS");

if (failed) process.exitCode = 1;
