#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { inboxPathForSession } from "../src/session/inbox.ts";
import { readJsonString } from "../src/session/session-json.ts";
import {
	buildRootPiEnv,
	findSubagentChild,
	getUserText,
	listJsonlFiles,
	parseJsonl,
	setup,
	writeAgent,
} from "./live-test-common.mjs";
import { LIVE_PI_RUN_TIMEOUT_MS, splitLiveTestModel } from "./live-test-config.mjs";
import { setTimeout as delay } from "node:timers/promises";

const piBin = process.env.PI_E2E_PI_BIN ?? "pi";

const repoRoot = resolve(import.meta.dirname, "..");

const extensionPath = join(repoRoot, "src", "index.ts");

const SCENARIOS = ["on", "off"];

const CHILD_AGENT = "asker";

const CHILD_NAME = "asker-probe";

const SUBAGENT_MESSAGE_TOOL = "subagent_message";

const QUESTION = "What is the code word?";

const POLL_MS = 500;

const startedRuns = [];

function token(prefix) {
	return `${prefix}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

function fixtureSource(sidecarLog) {
	return `import { appendFileSync, existsSync, readFileSync } from "node:fs";

export default function () {
	const session = process.env.PI_SUBAGENT_SESSION;

	process.on("exit", () => {
		const sidecar = session ? session + ".exit" : undefined;
		const line = sidecar && existsSync(sidecar) ? readFileSync(sidecar, "utf8").trim() : "null";

		appendFileSync(${JSON.stringify(sidecarLog)}, line + "\\n");
	});
}
`;
}

function childTask() {
	return [
		"Complete your task autonomously.",
		"",
		"Your task needs a code word that only your parent knows. Do not guess it and do not search for it.",
		`Ask your parent with the subagent_message tool: to "parent", kind "question", message "${QUESTION}".`,
		"If the tool result says this session is closing, stop at once and make no more tool calls.",
		"When you know the code word, write a one-line final report that ends with the code word.",
		"If you have no way to ask, write a one-line final report that says you need the code word from your parent.",
	].join("\n");
}

function parentPrompt(code) {
	return [
		`Call the subagent tool exactly once with agent "${CHILD_AGENT}", name "${CHILD_NAME}" and this task, copied verbatim:`,
		"",
		childTask(),
		"",
		`The code word is ${code}. Do not put it in that task. If the subagent's result says it requested help, its message is a question: call subagent_resume once with the sessionFile from that result and a task that answers the question ("The code word is ${code}."). If the result is a completion, do not resume it.`,
		"Do not do the task yourself. At the end reply with one line: PARENT DONE, then the last word of the subagent's latest report.",
	].join("\n");
}

function startPi(args, options) {
	const child = spawn(piBin, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
	const run = { child, stdout: "", stderr: "", exit: undefined, startedAt: Date.now() };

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

async function waitForExit(run) {
	while (!run.exit) {
		if (Date.now() > run.startedAt + LIVE_PI_RUN_TIMEOUT_MS) {
			run.killedBy = "run limit";
			run.child.kill("SIGKILL");
			break;
		}

		// oxlint-disable-next-line no-await-in-loop -- Polling is sequential by nature
		await delay(POLL_MS);
	}

	return run.exited;
}

function messageParts(message) {
	return Array.isArray(message?.content)
		? message.content
		: [{ type: "text", text: readJsonString(message?.content) ?? "" }];
}

function textOf(message) {
	return messageParts(message)
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

function toolCalls(entries, name) {
	return entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.flatMap((entry) => messageParts(entry.message))
		.filter((part) => part.type === "toolCall" && part.name === name);
}

function toolResults(entries, name) {
	return entries
		.filter((entry) => entry.message?.role === "toolResult" && entry.message.toolName === name)
		.map((entry) => entry.message);
}

function finalAnswers(entries) {
	return entries
		.filter(
			(entry) => entry.type === "message" && entry.message?.role === "assistant" && entry.message.stopReason === "stop",
		)
		.map((entry) => textOf(entry.message).trim())
		.filter(Boolean);
}

function timeline(entries) {
	return entries.map((entry, index) => {
		if (entry.type !== "message") return `#${index} ${entry.type}${entry.customType ? ` ${entry.customType}` : ""}`;
		const message = entry.message ?? {};

		const calls = messageParts(message)
			.filter((part) => part.type === "toolCall")
			.map((part) => `${part.name}(${JSON.stringify(part.arguments ?? {}).slice(0, 160)})`);

		const text = textOf(message).replace(/\s+/g, " ").slice(0, 220);

		return `#${index} ${message.role}${message.toolName ? ` ${message.toolName}` : ""}${calls.length ? ` calls ${calls.join(", ")}` : ""}${text ? `: ${JSON.stringify(text)}` : ""}`;
	});
}

function findParentSession(sessionDir) {
	for (const file of listJsonlFiles(sessionDir)) {
		const entries = parseJsonl(file);

		if (getUserText(entries).includes(`agent "${CHILD_AGENT}"`) && toolCalls(entries, "subagent").length > 0)
			return { file, entries };
	}

	return { file: undefined, entries: [] };
}

function readSidecarLog(path) {
	return existsSync(path)
		? readFileSync(path, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line))
		: [];
}

function inboxLetters(inbox) {
	if (!existsSync(inbox)) return [];

	return readdirSync(inbox, { recursive: true }).filter((name) => String(name).endsWith(".json"));
}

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

async function runScenario(ctx, scenario, checks) {
	const off = scenario === "off";
	const code = token("KESTREL");
	const workDir = join(ctx.tmpRoot, `work-${scenario}`);
	const sessionDir = join(ctx.sessionDir, scenario);
	const sidecarLog = join(ctx.tmpRoot, `sidecars-${scenario}.log`);
	const fixture = join(ctx.tmpRoot, `sidecar-log-${scenario}.ts`);
	const { model, thinking } = splitLiveTestModel(ctx.model);

	mkdirSync(workDir, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(fixture, fixtureSource(sidecarLog), "utf8");
	writeAgent(
		ctx.agentsDir,
		CHILD_AGENT,
		{
			name: CHILD_AGENT,
			description: "Live probe that asks its parent a question.",
			model,
			thinking,
			"auto-exit": "true",
			spawning: "false",
			extensions: fixture,
		},
		"You are a probe in a live test. Follow the task exactly.",
	);

	const run = startPi(
		[
			"-p",
			"--model",
			ctx.model,
			"--no-extensions",
			"-e",
			extensionPath,
			"--session-dir",
			sessionDir,
			parentPrompt(code),
		],
		{
			cwd: workDir,
			env: buildRootPiEnv(ctx.configDir, process.env, {
				PI_SUBAGENT_DISABLE_MESSAGING: off ? "1" : "",
				PI_SUBAGENT_DISABLE_DURABLE_TURN: "1",
				PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
			}),
		},
	);

	await waitForExit(run);
	checks.check(
		"parent exited with code 0 within the run limit",
		!run.killedBy && run.exit?.code === 0,
		`code ${run.exit?.code} ${run.killedBy ?? ""}`,
	);

	const parent = findParentSession(sessionDir);
	const child = findSubagentChild(parent.entries, CHILD_AGENT);
	const childSession = child?.sessionFile;
	const childEntries = childSession ? parseJsonl(childSession) : [];
	const launch = toolResults(parent.entries, "subagent").at(-1);
	const launchText = textOf(launch);
	const resumes = toolResults(parent.entries, "subagent_resume");
	const resumeCalls = toolCalls(parent.entries, "subagent_resume");
	const questionCalls = toolCalls(childEntries, SUBAGENT_MESSAGE_TOOL);
	const questionResults = toolResults(childEntries, SUBAGENT_MESSAGE_TOOL);
	const sidecars = readSidecarLog(sidecarLog);
	const childFinals = finalAnswers(childEntries);

	checks.check("parent session found", parent.file !== undefined, parent.file);
	checks.check("child session found from the subagent result", childEntries.length > 0, childSession);

	if (off) {
		checks.check("child never called subagent_message", questionCalls.length === 0);
		checks.check(
			"parent's result is a completion, not a help request",
			/completed/i.test(launchText) && !/requested help/.test(launchText),
			launchText.slice(0, 160),
		);
		checks.check(
			"the launch run's sidecar is done",
			sidecars[0]?.type === "done" && !sidecars.some((sidecar) => sidecar?.type === "ping"),
			JSON.stringify(sidecars),
		);
		checks.check("child ended with its report", childFinals.length > 0, JSON.stringify(childFinals.at(-1)));
		console.log(`  info: the parent resumed the child ${resumeCalls.length} times`);
	} else {
		const call = questionCalls[0];
		const result = questionResults[0];

		checks.check(
			"child asked one question to its parent",
			questionCalls.length === 1 && call?.arguments?.kind === "question" && call?.arguments?.to === "parent",
			JSON.stringify(call?.arguments),
		);
		checks.check(
			"the question took the ask-and-end path (parent in a sync wait)",
			result?.details?.verdict === "needs-input" && /needs input/.test(textOf(result)),
			textOf(result).slice(0, 200),
		);
		checks.check(
			"first sidecar is a ping with the question",
			sidecars[0]?.type === "ping" && String(sidecars[0]?.message).includes(QUESTION),
			JSON.stringify(sidecars[0]),
		);
		checks.check(
			"parent's result says the child requested help, with the question",
			/requested help and exited/.test(launchText) && launchText.includes(QUESTION),
			launchText.slice(0, 240),
		);
		checks.check(
			"the declined question left no letter in the parent's inbox",
			inboxLetters(inboxPathForSession(parent.file ?? "")).length === 0,
		);
		checks.check(
			"parent resumed the child once with the answer in the task",
			resumeCalls.length === 1 && JSON.stringify(resumeCalls[0]?.arguments).includes(code),
			JSON.stringify(resumeCalls[0]?.arguments)?.slice(0, 200),
		);
		checks.check("the resumed run read the answer", getUserText(childEntries).includes(code));
		checks.check(
			"the resumed child finished with a report that ends with the code word",
			childFinals.at(-1)?.includes(code) === true,
			JSON.stringify(childFinals.at(-1)),
		);
		checks.check("second sidecar is done", sidecars[1]?.type === "done", JSON.stringify(sidecars[1]));
		checks.check(
			"the resume result is a completion with the code word",
			resumes.length === 1 && textOf(resumes[0]).includes(code),
			textOf(resumes[0]).slice(0, 200),
		);
		checks.check("parent's last line names the code word", run.stdout.includes(code), run.stdout.trim().slice(-160));
	}

	console.log(`  parent stdout: ${JSON.stringify(run.stdout.trim().slice(-400))}`);

	if (run.stderr.trim()) console.log(`  parent stderr (tail): ${JSON.stringify(run.stderr.trim().slice(-800))}`);
	console.log(`  sidecars: ${JSON.stringify(sidecars)}`);
	console.log(`  parent session ${parent.file} timeline:`);

	for (const line of timeline(parent.entries)) console.log(`    ${line}`);
	console.log(`  child session ${childSession} timeline:`);

	for (const line of timeline(childEntries)) console.log(`    ${line}`);
}

function selectedScenarios() {
	const names = process.argv.slice(2);

	for (const name of names) {
		if (!SCENARIOS.includes(name))
			throw new Error(`Unknown scenario ${JSON.stringify(name)}; choose from ${SCENARIOS.join(", ")}.`);
	}

	return names.length > 0 ? names : SCENARIOS;
}

const scenarios = selectedScenarios();

const ctx = setup("question");

const results = [];

try {
	console.log(`model ${ctx.model}; scenarios ${scenarios.join(", ")}`);

	for (const scenario of scenarios) {
		console.log(`\n== scenario ${scenario} ==`);
		const checks = createChecks(scenario);
		const startedAt = Date.now();

		// oxlint-disable-next-line no-await-in-loop -- Scenarios share one config root and run one after another
		await runScenario(ctx, scenario, checks);
		console.log(`  scenario took ${Math.round((Date.now() - startedAt) / 1000)} s`);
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
