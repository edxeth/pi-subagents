#!/usr/bin/env node
/**
 * Live test of ticket 14 (ADR 0006, "Questions"): a background `pi -p` child
 * asks its parent a question and waits for the answer with
 * `subagent_wait_answer`.
 *
 * The child is a real `pi -p` run under this checkout's child extension
 * (`src/tools/subagent-done.ts`) with a real model; this script acts as its
 * parent: it accepts the question in the parent's inbox (as a live parent's
 * receiver does) and, in "reply", writes the reply letter into the child's
 * inbox. Scenarios (default: all):
 *
 * - reply: the answer arrives after a delay; the child continues and ends with
 *   a report that names the code word; sidecar `done`.
 * - deadline: no answer; `reply-deadline` 20 s ends the run as "needs input"
 *   with the question (sidecar `ping`, exit 0), never as a timeout.
 * - sigterm: SIGTERM during the wait; the process exits promptly (143).
 * - off: `PI_SUBAGENT_DISABLE_MESSAGING=1`: the child has neither tool, cannot
 *   ask, and ends with its report.
 * - idle: `idle-timeout` 20 s under this checkout's real background watcher,
 *   which this script runs on the child; the answer comes after the idle budget
 *   has passed. The child declares its wait (`<session>.wait`), the watcher
 *   counts the wait as progress and sends no signal, and the child ends with the
 *   code word (README "Waiting for the answer"). Run from a checkout before the
 *   declared wait, the watcher stops the child as an idle-timeout.
 *
 * Usage: PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] node scripts/test-e2e-live-wait-answer.mjs [reply] [deadline] [sigterm] [off] [idle]
 * Run it with the PI_SUBAGENT_* variables of an enclosing subagent unset.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { watchBackgroundSubagentWithRuntime } from "../src/runtime/background-watch.ts";
import { publishLetter } from "../src/runtime/message-sender.ts";
import { readAnswerWaitSidecar } from "../src/session/answer-wait-sidecar.ts";
import {
	claimLetter,
	createLetterId,
	inboxPathForSession,
	listPendingLetters,
	writeReceipt,
} from "../src/session/inbox.ts";
import { buildRootPiEnv, parseJsonl, setup } from "./live-test-common.mjs";
import { LIVE_PI_RUN_TIMEOUT_MS } from "./live-test-config.mjs";
import { sleep } from "./live-test-poll.mjs";

/** The `pi` this script runs: PI_E2E_PI_BIN, else the `pi` on PATH. */
const piBin = process.env.PI_E2E_PI_BIN ?? "pi";

const repoRoot = resolve(import.meta.dirname, "..");

const childExtension = join(repoRoot, "src", "tools", "subagent-done.ts");

const SCENARIOS = ["reply", "deadline", "sigterm", "off", "idle"];

const QUESTION = "What is the code word?";

/** The reply comes this long after the child's session records its wait call, so it arrives during the wait. */
const REPLY_DELAY_MS = 4000;

const DEADLINE_SECONDS = 20;

/**
 * The idle budget of the "idle" scenario; the reply comes this long after it has passed. Above one model turn
 * with a thinking level: the turn between the question's receipt and the wait call is silence (README "Stop a
 * runaway child with time limits"), and a budget of 8 s once stopped a child in that turn.
 */
const IDLE_SECONDS = 20;

const IDLE_REPLY_SLACK_MS = 4000;

const SIGTERM_PROMPT_MS = 5000;

const POLL_MS = 200;

const startedRuns = [];

function task() {
	return [
		"Complete your task autonomously.",
		"",
		"Your task needs a code word that only your parent knows. Do not guess it and do not search for it.",
		`Ask your parent with the subagent_message tool: to "parent", kind "question", message "${QUESTION}".`,
		"Then call subagent_wait_answer to wait for the answer.",
		"If a tool result says this session is closing, stop at once and make no more tool calls.",
		"When you know the code word, write a one-line final report that ends with the code word.",
		"If you have no way to ask, write a one-line final report that says you need the code word from your parent.",
	].join("\n");
}

function startChild(ctx, scenario) {
	const dir = join(ctx.tmpRoot, scenario);
	mkdirSync(dir, { recursive: true });
	const sessionFile = join(dir, "asker.jsonl");
	const parentInbox = inboxPathForSession(join(dir, "parent.jsonl"));
	mkdirSync(parentInbox, { recursive: true, mode: 0o700 });

	const env = buildRootPiEnv(ctx.configDir, process.env, {
		PI_SUBAGENT_SESSION: sessionFile,
		PI_SUBAGENT_PARENT_INBOX: parentInbox,
		PI_SUBAGENT_PARENT_PID: String(process.pid),
		PI_SUBAGENT_PARENT_AGENT: "",
		PI_SUBAGENT_NAME: "asker-probe",
		PI_SUBAGENT_AGENT: "asker",
		PI_SUBAGENT_REPLY_DEADLINE: String(scenario === "deadline" ? DEADLINE_SECONDS : 600),
		PI_DENY_TOOLS: "subagent,subagent_resume,subagent_wait,subagent_kill,subagent_status",
	});

	if (scenario === "off") env.PI_SUBAGENT_DISABLE_MESSAGING = "1";
	const startedAt = Date.now();

	if (scenario === "idle") {
		// The launch sets the run's start instant with every budget (src/launch/background.ts).
		env.PI_SUBAGENT_IDLE_TIMEOUT = String(IDLE_SECONDS);
		env.PI_SUBAGENT_TIMEOUT_STARTED_AT = String(startedAt);
	}

	const args = ["-p", "--model", ctx.model, "--no-extensions", "-e", childExtension, "--session", sessionFile, task()];
	// The watcher of "idle" probes the child's process group, so that child is its own group, as a real launch is.
	const child = spawn(piBin, args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"], detached: scenario === "idle" });
	const run = { child, stdout: "", stderr: "", exit: undefined, startedAt, sessionFile, parentInbox };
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

/** The parent's receiver, faked: accept every letter in the parent inbox. */
function acceptQuestions(run) {
	const ids = [];

	for (const name of listPendingLetters(run.parentInbox)) {
		const claimed = claimLetter(run.parentInbox, name);

		if (!claimed) continue;
		ids.push(claimed.id);
		writeReceipt(run.parentInbox, { id: claimed.id, verdict: "accepted", detail: "idle" });
	}

	return ids;
}

function entries(run) {
	return existsSync(run.sessionFile) ? parseJsonl(run.sessionFile) : [];
}

function toolCalls(list, name) {
	return list
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.flatMap((entry) => (Array.isArray(entry.message.content) ? entry.message.content : []))
		.filter((part) => part.type === "toolCall" && part.name === name);
}

function toolResultTexts(list, name) {
	return list
		.filter((entry) => entry.message?.role === "toolResult" && entry.message.toolName === name)
		.map((entry) => entry.message.content.map((part) => part.text ?? "").join(""));
}

function sidecar(run) {
	const path = `${run.sessionFile}.exit`;

	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}

/** This checkout's real background watcher on the child, as the parent runs it (`src/runtime/background-watch.ts`). */
function watchIdle(run) {
	const signals = [];

	const running = {
		id: "asker-probe",
		name: "asker-probe",
		task: QUESTION,
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: run.startedAt,
		sessionFile: run.sessionFile,
		timeoutBudget: { idleTimeoutSeconds: IDLE_SECONDS },
		childProcess: run.child,
	};

	const result = watchBackgroundSubagentWithRuntime(
		running,
		{
			cleanupNoSessionSessionFile() {},
			terminateBackgroundChildProcess(_running, signal) {
				signals.push({ signal, at: Date.now() });
				process.kill(-run.child.pid, signal);
			},
		},
		new AbortController().signal,
	);

	return { signals, result };
}

/** Drive the run until it exits: answer receipts, then do what the scenario does. */
async function drive(run, scenario, code) {
	let questionId;
	let waitSeenAt;
	let replied = false;
	let signalledAt;
	let declaredAt;
	let repliedAt;
	let questionAskedAt;

	while (!run.exit) {
		if (Date.now() > run.startedAt + LIVE_PI_RUN_TIMEOUT_MS) {
			run.child.kill("SIGKILL");
			break;
		}

		const ids = acceptQuestions(run);

		if (ids.length > 0 && !questionId) {
			questionId = ids[0];
			questionAskedAt = Date.now();
		}

		if (!waitSeenAt && toolCalls(entries(run), "subagent_wait_answer").length > 0) waitSeenAt = Date.now();

		if (scenario === "idle" && !declaredAt && readAnswerWaitSidecar(run.sessionFile)) declaredAt = Date.now();
		const replyDelayMs = scenario === "idle" ? IDLE_SECONDS * 1000 + IDLE_REPLY_SLACK_MS : REPLY_DELAY_MS;

		if (
			(scenario === "reply" || scenario === "idle") &&
			questionId &&
			!replied &&
			waitSeenAt &&
			Date.now() - waitSeenAt >= replyDelayMs
		) {
			publishLetter(
				{ label: "asker-probe", inbox: inboxPathForSession(run.sessionFile) },
				{ inbox: run.parentInbox, name: "root", agent: "", cwd: repoRoot },
				{ kind: "note", body: `The code word is ${code}.`, replyTo: questionId },
				createLetterId(),
			);
			replied = true;
			repliedAt = Date.now();
		}

		if (scenario === "sigterm" && !signalledAt && waitSeenAt) {
			// The call runs after the response that asks for it is recorded; polling is sequential by nature.
			// oxlint-disable-next-line no-await-in-loop
			await sleep(1500);
			signalledAt = Date.now();
			run.child.kill("SIGTERM");
		}

		// oxlint-disable-next-line no-await-in-loop
		await sleep(POLL_MS);
	}

	const exit = await run.exited;

	return { exit, questionId, questionAskedAt, signalledAt, waitSeenAt, declaredAt, repliedAt };
}

function check(results, scenario, name, ok, detail = "") {
	results.push({ scenario, name, ok });
	console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
}

async function runScenario(ctx, scenario, results) {
	const code = `CODE-${randomBytes(3).toString("hex").toUpperCase()}`;
	const run = startChild(ctx, scenario);
	const watch = scenario === "idle" ? watchIdle(run) : undefined;

	const { exit, questionId, questionAskedAt, signalledAt, waitSeenAt, declaredAt, repliedAt } = await drive(
		run,
		scenario,
		code,
	);

	const watched = watch ? await watch.result : undefined;
	const list = entries(run);
	const waitResults = toolResultTexts(list, "subagent_wait_answer");
	const outcome = sidecar(run);
	const c = (name, ok, detail) => check(results, scenario, name, ok, detail);

	if (scenario === "off") {
		c("no question was asked", toolCalls(list, "subagent_message").length === 0);
		c("exit 0", exit.code === 0, JSON.stringify(exit));
		c("sidecar is done", outcome?.type === "done", JSON.stringify(outcome));
	} else {
		c("the child asked its question", questionId !== undefined);
		c("the child called subagent_wait_answer", toolCalls(list, "subagent_wait_answer").length > 0);
	}

	if (scenario === "reply") {
		c(
			"the wait returned with the answer",
			waitResults.some((text) => /^The answer to your question m-[0-9a-f]{8} arrived/.test(text)),
			waitResults.join(" | "),
		);
		c("exit 0", exit.code === 0, JSON.stringify(exit));
		c("the final report names the code word", run.stdout.includes(code), run.stdout.trim().slice(-160));
		c("sidecar is done", outcome?.type === "done", JSON.stringify(outcome));
	}

	if (scenario === "deadline") {
		c(
			"the wait ended at the reply deadline",
			waitResults.some((text) => /reply deadline/.test(text)),
			waitResults.join(" | "),
		);
		c("exit 0, no signal", exit.code === 0 && exit.signal === null, JSON.stringify(exit));
		c(
			"sidecar is needs input with the question",
			outcome?.type === "ping" && String(outcome.message).includes(QUESTION),
			JSON.stringify(outcome),
		);
	}

	if (scenario === "idle") {
		c("the child declared its wait while it waited", declaredAt !== undefined);
		c(
			`the watcher sent no signal across an idle budget of ${IDLE_SECONDS} s`,
			watch.signals.length === 0 && watched?.timedOut === undefined,
			`signals ${JSON.stringify(watch.signals)}; timedOut ${JSON.stringify(watched?.timedOut)}`,
		);
		c(
			"the answer was sent after the idle budget had passed, and the wait returned with it",
			waitSeenAt !== undefined &&
				repliedAt !== undefined &&
				repliedAt - waitSeenAt >= IDLE_SECONDS * 1000 &&
				waitResults.some((text) => /^The answer to your question m-[0-9a-f]{8} arrived/.test(text)),
			`reply ${waitSeenAt && repliedAt ? repliedAt - waitSeenAt : "?"} ms after the wait call; ${waitResults.join(" | ")}`,
		);
		c("exit 0", exit.code === 0, JSON.stringify(exit));
		c("the final report names the code word", run.stdout.includes(code), run.stdout.trim().slice(-160));
		c(
			"the declaration is withdrawn after the run",
			declaredAt !== undefined && readAnswerWaitSidecar(run.sessionFile) === undefined,
		);
		const since = (at) => (at === undefined ? "never" : `+${at - run.startedAt} ms`);
		console.log(
			`  idle timeline from the spawn: question ${since(questionAskedAt)}, wait call ${since(waitSeenAt)}, ` +
				`declared ${since(declaredAt)}, reply ${since(repliedAt)}, ` +
				`signals ${watch.signals.map((entry) => since(entry.at)).join(" ") || "none"}, exit ${since(exit.at)}`,
		);
	}

	if (scenario === "sigterm") {
		const ms = signalledAt ? exit.at - signalledAt : undefined;
		c("SIGTERM was sent during the wait", signalledAt !== undefined);
		c(
			`exited within ${SIGTERM_PROMPT_MS} ms`,
			ms !== undefined && ms < SIGTERM_PROMPT_MS,
			`${ms} ms, ${JSON.stringify(exit)}`,
		);
		c("no needs input after a stop", outcome?.type !== "ping", JSON.stringify(outcome));
	}

	console.log(`  exit ${JSON.stringify(exit)}; sidecar ${JSON.stringify(outcome)}`);
	console.log(`  stdout: ${JSON.stringify(run.stdout.trim().slice(-300))}`);

	if (run.stderr.trim()) console.log(`  stderr (tail): ${JSON.stringify(run.stderr.trim().slice(-600))}`);
	console.log(`  child session ${run.sessionFile}:`);

	for (const entry of list.filter((item) => item.type === "message" || item.type === "custom_message")) {
		const message = entry.message ?? entry;
		const parts = Array.isArray(message.content) ? message.content : [{ type: "text", text: String(message.content) }];

		const text = parts
			.map((part) =>
				part.type === "toolCall" ? `call ${part.name}(${JSON.stringify(part.arguments)})` : (part.text ?? ""),
			)
			.join(" ")
			.replace(/\s+/g, " ");

		console.log(
			`    ${message.role ?? entry.customType}${message.toolName ? ` ${message.toolName}` : ""}: ${text.slice(0, 260)}`,
		);
	}
}

const names = process.argv.slice(2);

for (const name of names) {
	if (!SCENARIOS.includes(name))
		throw new Error(`Unknown scenario ${JSON.stringify(name)}; choose from ${SCENARIOS.join(", ")}.`);
}

const scenarios = names.length > 0 ? names : SCENARIOS;

const ctx = setup("wait-answer");

const results = [];

try {
	console.log(`model ${ctx.model}; scenarios ${scenarios.join(", ")}`);

	for (const scenario of scenarios) {
		console.log(`\n== scenario ${scenario} ==`);
		// Scenarios share one config root and run one after another.
		// oxlint-disable-next-line no-await-in-loop
		await runScenario(ctx, scenario, results);
	}
} finally {
	for (const run of startedRuns) {
		if (run.exit) continue;
		run.child.kill("SIGKILL");

		// The "idle" child is its own process group.
		try {
			process.kill(-run.child.pid, "SIGKILL");
		} catch {
			// The group is already gone.
		}
	}

	ctx.cleanup();
}

const failed = results.filter((result) => !result.ok);

console.log(`\n${results.length - failed.length}/${results.length} checks passed`);

if (failed.length > 0) process.exitCode = 1;
