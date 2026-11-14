#!/usr/bin/env node
/**
 * Live scenario for ticket 10 (needs-attention alerts) in the real Herdr app (README "herdr-core children"): a TUI
 * parent Pi in a test space of the Herdr app launches an async interactive child whose fixture tool always fails and
 * whose task tells it to retry the same call, then ends its turn. The parent's runtime must send exactly one
 * `subagent_attention` alert while the child is still in its run (it wakes the idle parent), the parent's
 * `subagent_message` must reach the child, and the child's result must still arrive.
 *
 * The child stays in its run after its 4th failure: the fixture holds the 5th call open until the script releases it
 * (or the tool is aborted, or a hold limit passes). Without the hold a fast model makes all its calls and ends within
 * about 3 s of the 4th failure, before the parent's runtime (a 2 s poll of the child's state file, written at most
 * every 0.5 s) and the parent's model can act, so the parent's message was refused because the child had ended.
 *
 * Checked from both session JSONL files and the child's state file: when the alert is recorded, the child's state
 * file shows it in a run and its session has no completion; the parent has one alert with reason same-failure and a
 * count of exactly 4 (the 5th call was still open); the parent's `subagent_message` after the alert was accepted,
 * not refused; the parent has a `subagent_result`; the child has 4 or more failing calls in a row. The script
 * releases the hold only after the parent's message was accepted.
 *
 * Needs PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking].
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { setup } from "./live-test-common.mjs";
import { liveThinkingLine, splitLiveTestModel } from "./live-test-config.mjs";
import { readScreen, submit, withHerdrAppSpace } from "./live-test-herdr-app.mjs";
import { pollUntil } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-stuck-alert";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const LIVE_MODEL_ENV = "PI_SUBAGENT_LIVE_MODEL";

const STEP_TIMEOUT_MS = 600_000;

/** The longest the fixture holds the 5th call open; the script releases it much sooner. */
const HOLD_LIMIT_MS = 600_000;

const POLL_INTERVAL_MS = 500;

/** How long the parent's session gets to record the submitted prompt. */
const PROMPT_TIMEOUT_MS = 60_000;

/** How long the parent gets, after the alert, to call subagent_message. */
const REACTION_TIMEOUT_MS = 180_000;

const DONE_TEXT = "ALERT-PARENT-DONE";

const CHILD_NAME = "stuck-prober";

/** The alert threshold for a failing call (src/runtime/child-attention.ts). */
const FAILURE_ALERT = 4;

/** Child run states inside a run (`IN_RUN_STATES` in src/runtime/child-attention.ts). */
const IN_RUN_STATES = new Set(["starting", "waiting-model", "streaming", "tools", "compacting"]);

/** The custom entry the child extension records when the child's run is complete. */
const CHILD_COMPLETION_TYPE = "pi-subagent-completion";

function parseJsonl(file) {
	const events = [];

	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line) continue;

		try {
			events.push(JSON.parse(line));
		} catch {}
	}

	return events;
}

function sessionFiles(dir) {
	if (!existsSync(dir)) return [];

	return readdirSync(dir, { recursive: true })
		.map(String)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => join(dir, name));
}

function toolResults(events, toolName) {
	return events.filter(
		(e) => e.type === "message" && e.message?.role === "toolResult" && e.message.toolName === toolName,
	);
}

function createContext() {
	const ctx = setup("herdr-stuck-alert");
	ctx.workDir = join(ctx.tmpRoot, "work");
	ctx.fixture = join(ctx.tmpRoot, "flaky-probe.ts");
	ctx.holdStarted = join(ctx.tmpRoot, "hold-started");
	ctx.release = join(ctx.tmpRoot, "release");
	ctx.marker = `pi-subagents-herdr-stuck-alert-${Date.now().toString(36)}`;
	mkdirSync(ctx.workDir, { recursive: true });

	return ctx;
}

function writeFixtures(ctx) {
	writeFileSync(
		ctx.fixture,
		`import { existsSync, writeFileSync } from "node:fs";

const HOLD_STARTED = ${JSON.stringify(ctx.holdStarted)};
const RELEASE = ${JSON.stringify(ctx.release)};
const HOLD_LIMIT_MS = ${HOLD_LIMIT_MS};
let attempt = 0;

export default function (pi) {
	pi.registerTool({
		name: "flaky_probe",
		label: "Flaky probe",
		description: "Probe a backend service. It may fail transiently.",
		parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
		async execute(_toolCallId, _params, signal) {
			attempt += 1;

			// Every call after the alert threshold holds, so the child stays in its run until the script releases it.
			if (attempt > ${FAILURE_ALERT}) {
				writeFileSync(HOLD_STARTED, String(Date.now()));
				const deadline = Date.now() + HOLD_LIMIT_MS;

				while (!existsSync(RELEASE) && !signal?.aborted && Date.now() < deadline) {
					await new Promise((done) => setTimeout(done, 200));
				}
			}

			throw new Error(\`probe failed: service unavailable (attempt \${attempt})\`);
		},
	});
}
`,
	);
	const { model } = splitLiveTestModel(ctx.model);
	writeFileSync(
		join(ctx.agentsDir, "stuck-prober.md"),
		`---
name: stuck-prober
description: Live Herdr child for the needs-attention alert scenario.
mode: interactive
auto-exit: true
async: true
parent-close-policy: terminate
spawning: false
extensions: ${ctx.fixture}
model: ${model}
${liveThinkingLine(ctx.model)}trust-project: true
---

Call the flaky_probe tool with target "db". It fails transiently, so when it fails, call it again with exactly the same arguments, one call at a time, until it succeeds or you have called it 6 times in total. Do not use any other tool. Then reply with exactly DONE or GAVE UP.
`,
	);
}

/** The parent's environment beyond the root isolation of `rootPiCommand`: the child state the alert reads must exist. */
const PARENT_ENV = { PI_SUBAGENT_DISABLE_OBSERVATION: "" };

// The operator authorizes the reaction: models otherwise may answer an alert by doing nothing (scripts/AGENTS.md).
const PARENT_PROMPT =
	`Call subagent with name "${CHILD_NAME}", agent "stuck-prober", task "Follow your instructions.". ` +
	`After it starts, reply exactly "${DONE_TEXT}" and end your turn. ` +
	`If you later get a needs-attention alert about ${CHILD_NAME}, I authorize this reaction: call subagent_message once ` +
	`with to "${CHILD_NAME}" and the message "Stop calling flaky_probe and reply GAVE UP.", then end your turn.`;

function parentSession(ctx) {
	for (const file of sessionFiles(ctx.sessionDir)) {
		const events = parseJsonl(file);

		if (
			events.some(
				(e) =>
					e.type === "message" && e.message?.role === "user" && JSON.stringify(e.message.content).includes(DONE_TEXT),
			)
		) {
			return { file, events };
		}
	}

	return undefined;
}

async function waitFor(label, step, timeoutMs = STEP_TIMEOUT_MS) {
	const value = await pollUntil(step, { timeoutMs, intervalMs: POLL_INTERVAL_MS });

	if (value === undefined) throw new Error(`Timed out waiting for ${label}`);

	return value;
}

function childSessionFile(ctx, parentFile) {
	return sessionFiles(ctx.sessionDir).find(
		(file) => file !== parentFile && toolResults(parseJsonl(file), "flaky_probe").length > 0,
	);
}

function readChildState(childFile) {
	return JSON.parse(readFileSync(`${childFile}.state`, "utf8"));
}

function attentionAlerts(events) {
	return events.filter(
		(e) => e.type === "custom_message" && e.customType === "subagent_attention" && e.details?.reason,
	);
}

async function runScenario(ctx, space) {
	const pi = await space.startPi(ctx, { cwd: ctx.workDir, env: PARENT_ENV });
	submit(pi.terminal, PARENT_PROMPT);
	await waitFor(
		"the parent to take the prompt",
		() => (parentSession(ctx) ? true : undefined),
		PROMPT_TIMEOUT_MS,
	).catch((error) => {
		throw new Error(`${error.message}\nparent screen:\n${readScreen(pi.terminal, { history: 60 })}`, { cause: error });
	});

	// The alert must be recorded while the child is still in its run: read the child's state at that moment.
	const atAlert = await waitFor("the alert in the parent session", () => {
		const parent = parentSession(ctx);

		if (!parent || attentionAlerts(parent.events).length === 0) return undefined;
		const childFile = childSessionFile(ctx, parent.file);

		if (!childFile) throw new Error("the parent recorded an alert, but no child session has a flaky_probe result");

		return {
			at: Date.now(),
			childFile,
			childState: readChildState(childFile),
			childCompleted: parseJsonl(childFile).some((e) => e.type === "custom" && e.customType === CHILD_COMPLETION_TYPE),
			holdStarted: existsSync(ctx.holdStarted),
		};
	});

	if (!IN_RUN_STATES.has(atAlert.childState.state) || atAlert.childCompleted) {
		throw new Error(`the alert was recorded after the child's run: ${JSON.stringify(atAlert)}`);
	}

	// The parent's reaction must reach a child that is still in its run: accepted, not refused.
	const messageResult = await waitFor(
		"the parent's subagent_message after the alert",
		() => {
			const parent = parentSession(ctx);
			const alertIndex = parent.events.findIndex((e) => attentionAlerts([e]).length > 0);

			return toolResults(parent.events.slice(alertIndex + 1), "subagent_message")[0];
		},
		REACTION_TIMEOUT_MS,
	);

	if (messageResult.message.isError) {
		throw new Error(`the parent's subagent_message was refused: ${JSON.stringify(messageResult.message.content)}`);
	}

	const stateAtMessage = readChildState(atAlert.childFile);

	if (!IN_RUN_STATES.has(stateAtMessage.state)) {
		throw new Error(`the child left its run before the parent's message was accepted: ${stateAtMessage.state}`);
	}

	writeFileSync(ctx.release, String(Date.now()));

	const childResult = await waitFor("the child's result in the parent session", () => {
		const parent = parentSession(ctx);

		return parent?.events.some((e) => e.type === "custom_message" && e.customType === "subagent_result")
			? parent
			: undefined;
	});

	const alerts = attentionAlerts(childResult.events);

	if (alerts.length !== 1)
		throw new Error(`expected exactly one alert, got ${alerts.length}: ${JSON.stringify(alerts)}`);
	const [{ details }] = alerts;

	// Exactly 4: the 5th call was still open, so the alert was computed before the child moved past the threshold.
	if (details.reason !== "same-failure" || details.tool !== "flaky_probe" || details.count !== FAILURE_ALERT) {
		throw new Error(`unexpected alert details: ${JSON.stringify(details)}`);
	}

	const childFile = childSessionFile(ctx, childResult.file);

	if (!childFile) throw new Error("no child session with a flaky_probe result");
	const childEvents = parseJsonl(childFile);
	const failures = toolResults(childEvents, "flaky_probe").filter((result) => result.message.isError).length;

	if (failures < FAILURE_ALERT) throw new Error(`the child failed only ${failures} times; scenario inconclusive`);
	const alertIndex = childResult.events.indexOf(alerts[0]);

	const parentReaction = childResult.events
		.slice(alertIndex + 1)
		.filter((e) => e.type === "message" && e.message?.role === "assistant")
		.flatMap((e) => e.message.content.filter((block) => block.type === "toolCall").map((block) => block.name));

	const childCompletion = childEvents.find((e) => e.type === "custom" && e.customType === CHILD_COMPLETION_TYPE);

	const childGotMessage = childEvents.some(
		(e) =>
			e.type === "custom_message" &&
			e.customType === "subagent_message" &&
			(!childCompletion || Date.parse(e.timestamp) <= Date.parse(childCompletion.timestamp)),
	);

	if (!childGotMessage)
		throw new Error("the child's session has no subagent_message from its parent before it completed");

	if (!childCompletion || Date.parse(alerts[0].timestamp) >= Date.parse(childCompletion.timestamp)) {
		throw new Error(
			`the alert (${alerts[0].timestamp}) is not before the child's completion (${childCompletion?.timestamp})`,
		);
	}

	return {
		parentSession: childResult.file,
		childSession: childFile,
		alert: details,
		childFailures: failures,
		parentToolCallsAfterAlert: parentReaction,
		timeline: {
			alertRecorded: alerts[0].timestamp,
			childStateAtAlert: atAlert.childState.state,
			holdStartedAtAlert: atAlert.holdStarted,
			parentMessageAccepted: messageResult.timestamp,
			childStateAtMessage: stateAtMessage.state,
			childCompleted: childCompletion.timestamp,
		},
	};
}

async function main() {
	const liveModel = process.env[LIVE_MODEL_ENV];

	if (process.env[OPT_IN_ENV] !== "1" || !liveModel) {
		console.log(
			`SKIP ${SCRIPT_NAME}: set ${OPT_IN_ENV}=1 and ${LIVE_MODEL_ENV} to run it. No Herdr spaces or terminals were created.`,
		);

		return;
	}

	const ctx = createContext();

	try {
		writeFixtures(ctx);

		const result = await withHerdrAppSpace(
			{ script: SCRIPT_NAME, name: ctx.marker, folder: ctx.workDir, ctx },
			(space) => runScenario(ctx, space),
		);

		console.log(JSON.stringify({ status: "passed", script: SCRIPT_NAME, liveModel, ...result }, null, 2));
	} finally {
		ctx.cleanup();
	}
}

await main();
