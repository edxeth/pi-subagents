#!/usr/bin/env node
/**
 * Live scenario for ticket 10 (needs-attention alerts) in the real Herdr app (README "herdr-core children"): a TUI
 * parent Pi in a test space of the Herdr app launches an async interactive child whose fixture tool always fails and
 * whose task tells it to retry the same call, then ends its turn. The parent's runtime must send exactly one
 * `subagent_attention` alert (it wakes the idle parent), and the child's result must still arrive. Checked from both
 * session JSONL files: the parent has one alert with reason same-failure and a count of 4 or more, and a
 * `subagent_result`; the child has 4 or more failing calls in a row. The parent model may react to the alert
 * (message, kill, or nothing); every reaction passes as long as the alert came once and the result arrived.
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

const POLL_INTERVAL_MS = 500;

/** How long the parent's session gets to record the submitted prompt. */
const PROMPT_TIMEOUT_MS = 60_000;

const DONE_TEXT = "ALERT-PARENT-DONE";

const CHILD_NAME = "stuck-prober";

/** The alert threshold for a failing call (src/runtime/child-attention.ts). */
const FAILURE_ALERT = 4;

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
	ctx.marker = `pi-subagents-herdr-stuck-alert-${Date.now().toString(36)}`;
	mkdirSync(ctx.workDir, { recursive: true });

	return ctx;
}

function writeFixtures(ctx) {
	writeFileSync(
		ctx.fixture,
		`let attempt = 0;

export default function (pi) {
	pi.registerTool({
		name: "flaky_probe",
		label: "Flaky probe",
		description: "Probe a backend service. It may fail transiently.",
		parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
		async execute() {
			attempt += 1;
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

const PARENT_PROMPT =
	`Call subagent with name "${CHILD_NAME}", agent "stuck-prober", task "Follow your instructions.". ` +
	`After it starts, reply exactly "${DONE_TEXT}" and end your turn.`;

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

	const childResult = await waitFor("the child's result in the parent session", () => {
		const parent = parentSession(ctx);

		return parent?.events.some((e) => e.type === "custom_message" && e.customType === "subagent_result")
			? parent
			: undefined;
	});

	const alerts = childResult.events.filter(
		(e) => e.type === "custom_message" && e.customType === "subagent_attention" && e.details?.reason,
	);

	if (alerts.length !== 1)
		throw new Error(`expected exactly one alert, got ${alerts.length}: ${JSON.stringify(alerts)}`);
	const [{ details }] = alerts;

	if (details.reason !== "same-failure" || details.tool !== "flaky_probe" || details.count < FAILURE_ALERT) {
		throw new Error(`unexpected alert details: ${JSON.stringify(details)}`);
	}

	const childFile = sessionFiles(ctx.sessionDir).find(
		(file) => file !== childResult.file && toolResults(parseJsonl(file), "flaky_probe").length > 0,
	);

	if (!childFile) throw new Error("no child session with a flaky_probe result");
	const failures = toolResults(parseJsonl(childFile), "flaky_probe").filter((result) => result.message.isError).length;

	if (failures < FAILURE_ALERT) throw new Error(`the child failed only ${failures} times; scenario inconclusive`);
	const alertIndex = childResult.events.indexOf(alerts[0]);

	const parentReaction = childResult.events
		.slice(alertIndex + 1)
		.filter((e) => e.type === "message" && e.message?.role === "assistant")
		.flatMap((e) => e.message.content.filter((block) => block.type === "toolCall").map((block) => block.name));

	return {
		parentSession: childResult.file,
		childSession: childFile,
		alert: details,
		childFailures: failures,
		parentToolCallsAfterAlert: parentReaction,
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
