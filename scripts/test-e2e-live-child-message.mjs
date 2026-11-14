#!/usr/bin/env node
/**
 * Live test of ticket 04 (ADR 0006): a running child messages its parent.
 *
 * Scenarios (default: all of them):
 *
 * - harness-on: this script plays the parent. It launches a `pi -p` child
 *   under the child extension (`src/tools/subagent-done.ts`) with the env a
 *   background launch gives it (`getBaseSubagentEnvVars`), so
 *   `PI_SUBAGENT_PARENT_INBOX` points at an inbox this script owns and nobody
 *   reads. The child is told to send its parent a note before it finishes.
 *   Checks: the letter waits in that inbox (matched by the id the child's tool
 *   result names, with the runtime's sender identity), the child's tool result
 *   says "queued" (no receiver runs), and the child exits soon after its
 *   `session_shutdown`.
 * - harness-off: the same with `PI_SUBAGENT_DISABLE_MESSAGING=1`: the child has
 *   no `subagent_message` tool and no letter arrives.
 * - sync-on: a real `pi -p` parent under the extension launches a child
 *   synchronously (`PI_SUBAGENT_DISABLE_DURABLE_TURN=1`: since ticket 15 a
 *   print-mode parent otherwise launches async and holds its run in the
 *   durable turn, which `test-e2e-live-background-parent.mjs` covers) whose
 *   task is to message its parent mid-run and then finish. Checks from the parent's session JSONL: the
 *   envelope (relation child, the letter id from the child's tool result) is
 *   recorded after the `subagent` tool result, since the parent reads only
 *   after its sync wait (ADR 0006, delivery table). From the child's session
 *   JSONL: the receipt says the parent waits for its result.
 * - sync-off: the same parent with `PI_SUBAGENT_DISABLE_MESSAGING=1`: the child
 *   has no tool, the parent records no envelope and its inbox gets no letter.
 *
 * Usage: PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] node scripts/test-e2e-live-child-message.mjs [harness-on] [harness-off] [sync-on] [sync-off]
 * Run it with the PI_SUBAGENT_* variables of an enclosing subagent unset.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { getBaseSubagentEnvVars } from "../src/launch/prep.ts";
import { getSkillVisibilitySpec } from "../src/launch/skill-visibility.ts";
import { inboxPathForSession, listPendingLetters } from "../src/session/inbox.ts";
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
import { sleep } from "./live-test-poll.mjs";

/** The `pi` this script runs: PI_E2E_PI_BIN, else the `pi` on PATH. */
const piBin = process.env.PI_E2E_PI_BIN ?? "pi";

const repoRoot = resolve(import.meta.dirname, "..");

const subagentDonePath = join(repoRoot, "src", "tools", "subagent-done.ts");

const extensionPath = join(repoRoot, "src", "index.ts");

const SCENARIOS = ["harness-on", "harness-off", "sync-on", "sync-off", "sync-narrowed"];

/** How long a child may live after its `session_shutdown`; a live handle would keep a `pi -p` child running for good. */
const EXIT_AFTER_SHUTDOWN_LIMIT_MS = 10_000;

const POLL_MS = 100;

const SUBAGENT_MESSAGE_CUSTOM_TYPE = "subagent_message";

const SUBAGENT_MESSAGE_TOOL = "subagent_message";

/** The tools the child's task needs; `codemode` is how some configs expose bash. */
const CHILD_TASK_TOOLS = new Set([SUBAGENT_MESSAGE_TOOL, "bash", "codemode"]);

/** The receipt state for a child whose parent waits for its result (ADR 0006, "Receipts"). */
const AWAITED_RECEIPT = "Accepted by parent (waiting for your result; your parent reads this after you finish)";

/** The trust boundary line of an envelope from a child (ADR 0006, "Trust boundary"). */
const CHILD_BOUNDARY = /verify its claims/i;

const CHILD_AGENT = "messenger";

/** The launch handle; the `subagent` tool requires lower-kebab names of 2 to 4 words. */
const CHILD_NAME = "probe-messenger";

/** Every process this script started, so a failed scenario cannot leave one running. */
const startedRuns = [];

/** Marks the child's session shutdown, so the exit check can measure the time to exit after it. */
const SHUTDOWN_FIXTURE = `import { writeFileSync } from "node:fs";

export default function (pi) {
	pi.on("session_shutdown", () => writeFileSync(process.env.PI_SUBAGENT_LIVE_SHUTDOWN_MARKER, String(Date.now())));
}
`;

function token(prefix) {
	return `${prefix}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

function childTask(code) {
	return [
		"Complete your task autonomously.",
		"",
		`1. Call the subagent_message tool once with to "parent", kind "note" and message "Checkpoint ${code}: the probe reached its midpoint."`,
		"2. Then run the bash command `echo second-half` once.",
		"3. Then reply with one line: FINISHED.",
		"",
		"If you have no subagent_message tool, skip step 1 and say so in your final line.",
		"",
		"Your FINAL assistant message should summarize what you accomplished.",
	].join("\n");
}

/** One scenario's checks; a failed check fails the script, and every check is printed as evidence. */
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

function readMarker(path) {
	return existsSync(path) ? Number(readFileSync(path, "utf8")) : undefined;
}

/** Wait for an exit: killed after the run limit, or once the process outlives its shutdown marker by the exit limit. */
async function waitForExit(run, shutdownMarker) {
	const runDeadline = run.startedAt + LIVE_PI_RUN_TIMEOUT_MS;

	while (!run.exit) {
		const shutdownAt = shutdownMarker ? readMarker(shutdownMarker) : undefined;
		const overShutdown = shutdownAt !== undefined && Date.now() - shutdownAt > EXIT_AFTER_SHUTDOWN_LIMIT_MS;

		if (overShutdown || Date.now() > runDeadline) {
			run.killedBy = overShutdown ? "exit limit after session_shutdown" : "run limit";
			run.child.kill("SIGKILL");
			break;
		}

		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await sleep(POLL_MS);
	}

	return run.exited;
}

function messageParts(message) {
	// A user message may hold its text as a plain string.
	return Array.isArray(message.content)
		? message.content
		: [{ type: "text", text: readJsonString(message.content) ?? "" }];
}

/** A compact line per session entry, so the evidence shows where each message landed. */
function timeline(entries) {
	return entries.map((entry, index) => {
		if (entry.type === "message") {
			const message = entry.message ?? {};
			const parts = messageParts(message);
			const tools = parts.filter((part) => part.type === "toolCall").map((part) => part.name);

			const text = parts
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join(" ")
				.slice(0, 200);

			return `#${index} message ${message.role}${message.toolName ? ` ${message.toolName}` : ""}${tools.length ? ` calls ${tools.join(",")}` : ""}${text ? `: ${JSON.stringify(text)}` : ""}`;
		}

		if (entry.type === "custom_message")
			return `#${index} custom_message ${entry.customType} details=${JSON.stringify(entry.details)}`;

		return `#${index} ${entry.type}`;
	});
}

function toolCallNames(entries) {
	return entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.flatMap((entry) => messageParts(entry.message))
		.filter((part) => part.type === "toolCall")
		.map((part) => part.name);
}

function toolResultIndex(entries, toolName) {
	return entries.findIndex((entry) => entry.message?.role === "toolResult" && entry.message.toolName === toolName);
}

function toolResultText(entries, toolName) {
	const at = toolResultIndex(entries, toolName);

	return at < 0
		? undefined
		: messageParts(entries[at].message)
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n");
}

function envelopeEntries(entries) {
	return entries.filter(
		(entry) => entry.type === "custom_message" && entry.customType === SUBAGENT_MESSAGE_CUSTOM_TYPE,
	);
}

/** The letter id a receipt text names ("Message id: m-…"), or undefined. */
function receiptLetterId(text) {
	return /Message id: (m-[0-9a-f]{8})/.exec(text ?? "")?.[1];
}

function readPendingLetters(inbox) {
	return listPendingLetters(inbox).map((name) => JSON.parse(readFileSync(join(inbox, name), "utf8")));
}

function lastAssistantText(entries) {
	const last = entries.findLast((entry) => entry.type === "message" && entry.message?.role === "assistant");

	return last
		? messageParts(last.message)
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join(" ")
		: "";
}

/** `duplicate`, `auxiliary` or `clean_yield` (scripts/AGENTS.md; reference: classifyOutcome in test-e2e-live-builtin-tools.mjs). */
function classifyOutcome(parentEntries, childEntries) {
	const parentTools = toolCallNames(parentEntries).filter((name) => name !== "subagent");

	if (parentTools.length > 0) return `duplicate (parent called ${parentTools.join(", ")})`;
	const extra = toolCallNames(childEntries).filter((name) => !CHILD_TASK_TOOLS.has(name));

	return extra.length > 0 ? `auxiliary (child called ${extra.join(", ")})` : "clean_yield";
}

function printSession(label, file, entries) {
	console.log(`  ${label} session ${file} timeline:`);

	for (const line of timeline(entries)) console.log(`    ${line}`);
}

function printEnvelopes(entries) {
	console.log("  envelope entries (JSONL):");

	for (const entry of envelopeEntries(entries)) console.log(`    ${JSON.stringify(entry)}`);
}

function printRun(label, run) {
	console.log(`  ${label} stdout:`);
	console.log(run.stdout.trim().replace(/^/gm, "    "));

	if (run.stderr.trim()) {
		console.log(`  ${label} stderr (tail):`);
		console.log(run.stderr.trim().slice(-2000).replace(/^/gm, "    "));
	}
}

function checkChildExit(checks, run, shutdownMarker) {
	const shutdownAt = readMarker(shutdownMarker);

	checks.check("child ran its session_shutdown", shutdownAt !== undefined);
	checks.check(
		`child exited within ${EXIT_AFTER_SHUTDOWN_LIMIT_MS} ms of session_shutdown`,
		!run.killedBy && run.exit && shutdownAt !== undefined && run.exit.at - shutdownAt <= EXIT_AFTER_SHUTDOWN_LIMIT_MS,
		run.killedBy
			? `killed: ${run.killedBy}`
			: `exit ${run.exit?.code} ${run.exit?.signal ?? ""} ${shutdownAt === undefined ? "" : `${run.exit.at - shutdownAt} ms after shutdown`}`,
	);
	checks.check("child exit code is 0", run.exit?.code === 0, `code ${run.exit?.code}`);
}

/** The harness plays the parent: the child gets the launch env and an inbox nobody reads. */
async function scenarioHarness(ctx, files, checks, off) {
	const code = token("HERON");
	const task = childTask(code);
	const shutdownMarker = join(files.workDir, "session-shutdown");
	const parentInbox = inboxPathForSession(files.parentSession);

	const launchEnv = getBaseSubagentEnvVars(
		{
			agentDefs: null,
			denySet: new Set(),
			runtimePaths: { localAgentConfigDir: null },
			sessionFile: files.parentSession,
			skillLaunchPlan: { visibilitySpec: getSkillVisibilitySpec(undefined) },
		},
		{ agent: "message-probe", name: "probe", title: "Child message probe", task },
		() => "standalone",
	);

	checks.check(
		"launch env names the parent's inbox",
		launchEnv.PI_SUBAGENT_PARENT_INBOX === parentInbox,
		launchEnv.PI_SUBAGENT_PARENT_INBOX,
	);
	writeFileSync(files.fixture, SHUTDOWN_FIXTURE, "utf8");

	const run = startPi(
		[
			"-p",
			"--session",
			files.childSession,
			"--no-extensions",
			"-e",
			subagentDonePath,
			"-e",
			files.fixture,
			"--model",
			ctx.model,
			task,
		],
		{
			cwd: files.workDir,
			env: buildRootPiEnv(ctx.configDir, process.env, {
				...launchEnv,
				PI_SUBAGENT_AUTO_EXIT: "1",
				PI_SUBAGENT_SESSION: files.childSession,
				PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
				PI_SUBAGENT_DISABLE_MESSAGING: off ? "1" : "",
				PI_SUBAGENT_LIVE_SHUTDOWN_MARKER: shutdownMarker,
			}),
		},
	);

	await waitForExit(run, shutdownMarker);
	const entries = parseJsonl(files.childSession);
	const receipt = toolResultText(entries, SUBAGENT_MESSAGE_TOOL);
	const letters = readPendingLetters(parentInbox);

	if (off) {
		checks.check("child never called subagent_message", !toolCallNames(entries).includes(SUBAGENT_MESSAGE_TOOL));
		checks.check("parent inbox got no letter", letters.length === 0, `${letters.length} letters`);
	} else {
		const letterId = receiptLetterId(receipt);
		const letter = letters.find((candidate) => candidate.id === letterId);

		checks.check("child called subagent_message", toolCallNames(entries).includes(SUBAGENT_MESSAGE_TOOL));
		// Nobody reads the harness inbox, so no receipt comes back (ADR 0006, "Receipts").
		checks.check(
			"receipt is queued for the parent and names the letter id",
			/^Queued for parent: no receipt yet\. Message id: m-[0-9a-f]{8}\.$/.test(receipt ?? ""),
			receipt,
		);
		checks.check("the letter with that id waits in the parent's inbox", letter !== undefined, letterId);
		checks.check("exactly one letter arrived", letters.length === 1, `${letters.length} letters`);
		checks.check(
			"letter kind is note and its body carries the code",
			letter?.kind === "note" && letter.body.includes(code),
		);
		// The runtime writes the sender identity; the model never chooses it.
		checks.check(
			"letter sender is the child's own inbox, name and agent",
			letter?.from?.inbox === inboxPathForSession(files.childSession) &&
				letter.from.name === "probe" &&
				letter.from.agent === "message-probe",
			JSON.stringify(letter?.from),
		);
		console.log(`  letter (JSON): ${JSON.stringify(letter)}`);
	}

	console.log(`  child subagent_message result: ${JSON.stringify(receipt)}`);
	checkChildExit(checks, run, shutdownMarker);
	printRun("child", run);
	printSession("child", files.childSession, entries);
}

function findParentSession(sessionDir, code) {
	for (const file of listJsonlFiles(sessionDir)) {
		const entries = parseJsonl(file);

		if (getUserText(entries).includes(`Checkpoint ${code}`) && toolCallNames(entries).includes("subagent")) {
			return { file, entries };
		}
	}

	return { file: undefined, entries: [] };
}

/**
 * A real `pi -p` parent launches the child and sits in the sync wait while the child messages it.
 * `tools` narrows the non-spawning child's tools, which must still carry `subagent_message` (ticket 04).
 */
async function scenarioSync(ctx, files, checks, off, tools) {
	const code = token("OSPREY");

	const frontmatter = {
		name: CHILD_AGENT,
		description: "Live probe that messages its parent mid-run.",
		model: splitLiveTestModel(ctx.model).model,
		"auto-exit": "true",
		spawning: "false",
		thinking: splitLiveTestModel(ctx.model).thinking,
	};

	if (tools) frontmatter.tools = tools;
	writeAgent(ctx.agentsDir, CHILD_AGENT, frontmatter, "You are a probe in a live test. Follow the task exactly.");

	const prompt = [
		`Call the subagent tool exactly once with agent "${CHILD_AGENT}", name "${CHILD_NAME}" and this task, copied verbatim:`,
		"",
		childTask(code),
		"",
		"Do not do the task yourself. When the subagent's result is in, reply with one line: PARENT DONE, then the checkpoint code word your subagent sent you in a message, or NO MESSAGE if it sent none.",
	].join("\n");

	const run = startPi(
		["-p", "--model", ctx.model, "--no-extensions", "-e", extensionPath, "--session-dir", ctx.sessionDir, prompt],
		{
			cwd: files.workDir,
			env: buildRootPiEnv(ctx.configDir, process.env, {
				PI_SUBAGENT_DISABLE_MESSAGING: off ? "1" : "",
				// The sync wait this scenario checks; the durable turn would launch the child async.
				PI_SUBAGENT_DISABLE_DURABLE_TURN: "1",
				PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
			}),
		},
	);

	await waitForExit(run, undefined);
	checks.check(
		"parent exited with code 0 within the run limit",
		!run.killedBy && run.exit?.code === 0,
		`code ${run.exit?.code} ${run.killedBy ?? ""}`,
	);
	const parent = findParentSession(ctx.sessionDir, code);
	const childDetails = findSubagentChild(parent.entries, CHILD_AGENT);
	const childSession = childDetails?.sessionFile;
	const childEntries = childSession ? parseJsonl(childSession) : [];

	checks.check("parent session found", parent.file !== undefined, parent.file);
	checks.check("child session found from the subagent result", childEntries.length > 0, childSession);
	const receipt = toolResultText(childEntries, SUBAGENT_MESSAGE_TOOL);
	const envelopes = envelopeEntries(parent.entries);
	const parentInbox = parent.file ? inboxPathForSession(parent.file) : undefined;
	const pending = parentInbox && existsSync(parentInbox) ? readPendingLetters(parentInbox) : [];

	if (off) {
		checks.check("child never called subagent_message", !toolCallNames(childEntries).includes(SUBAGENT_MESSAGE_TOOL));
		checks.check("parent records no envelope", envelopes.length === 0);
		checks.check("parent inbox holds no letter", pending.length === 0, `${pending.length} letters`);
	} else {
		const letterId = receiptLetterId(receipt);

		const at = parent.entries.findIndex(
			(entry) => entry.type === "custom_message" && entry.details?.letterId === letterId,
		);

		const envelope = parent.entries[at];

		// A model may retry a refused launch; the wait that ended is the last `subagent` result.
		const resultAt = parent.entries.findLastIndex(
			(entry) => entry.message?.role === "toolResult" && entry.message.toolName === "subagent",
		);

		checks.check("child called subagent_message", toolCallNames(childEntries).includes(SUBAGENT_MESSAGE_TOOL));
		checks.check(
			"receipt says the parent waits for the child's result",
			receipt?.startsWith(AWAITED_RECEIPT) === true,
			receipt,
		);
		checks.check("parent records the envelope with the letter id", at >= 0, letterId);
		checks.check(
			"envelope relation is child and kind is note",
			envelope?.details?.relation === "child" && envelope.details.kind === "note",
			JSON.stringify(envelope?.details),
		);
		checks.check(
			"envelope carries the code and the verify-claims line",
			readJsonString(envelope?.content)?.includes(code) && CHILD_BOUNDARY.test(readJsonString(envelope?.content) ?? ""),
		);
		checks.check(
			"envelope lands after the subagent tool result",
			resultAt >= 0 && resultAt < at,
			`subagent result #${resultAt}, envelope #${at}`,
		);
		checks.check("parent's final answer names the code", lastAssistantText(parent.entries).includes(code), code);
		checks.check(
			"claimed letter is deleted once recorded",
			pending.length === 0 && !existsSync(join(parentInbox ?? "", "claimed", `${letterId}.json`)),
		);
	}

	console.log(`  child subagent_message result: ${JSON.stringify(receipt)}`);
	console.log(`  outcome: ${classifyOutcome(parent.entries, childEntries)}`);
	printRun("parent", run);
	printSession("parent", parent.file, parent.entries);
	printEnvelopes(parent.entries);
	printSession("child", childSession, childEntries);
}

const RUNNERS = {
	"harness-on": (ctx, files, checks) => scenarioHarness(ctx, files, checks, false),
	"harness-off": (ctx, files, checks) => scenarioHarness(ctx, files, checks, true),
	"sync-on": (ctx, files, checks) => scenarioSync(ctx, files, checks, false),
	"sync-off": (ctx, files, checks) => scenarioSync(ctx, files, checks, true),
	"sync-narrowed": (ctx, files, checks) => scenarioSync(ctx, files, checks, false, "read, bash"),
};

function selectedScenarios() {
	const names = process.argv.slice(2);

	for (const name of names) {
		if (!SCENARIOS.includes(name))
			throw new Error(`Unknown scenario ${JSON.stringify(name)}; choose from ${SCENARIOS.join(", ")}.`);
	}

	return names.length > 0 ? names : SCENARIOS;
}

const scenarios = selectedScenarios();

const ctx = setup("child-message");

const results = [];

try {
	console.log(`model ${ctx.model}; scenarios ${scenarios.join(", ")}`);

	for (const scenario of scenarios) {
		const workDir = join(ctx.tmpRoot, `work-${scenario}`);

		const files = {
			workDir,
			fixture: join(ctx.tmpRoot, "shutdown-fixture.ts"),
			parentSession: join(ctx.sessionDir, "harness", `${scenario}-parent.jsonl`),
			childSession: join(ctx.sessionDir, "harness", `${scenario}-child.jsonl`),
		};

		mkdirSync(workDir, { recursive: true });
		mkdirSync(join(ctx.sessionDir, "harness"), { recursive: true });
		console.log(`\n== scenario ${scenario} ==`);
		const checks = createChecks(scenario);
		const startedAt = Date.now();

		// Scenarios share one config root and run one after another.
		// oxlint-disable-next-line no-await-in-loop
		await RUNNERS[scenario](ctx, files, checks);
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
