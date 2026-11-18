#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readJsonString } from "../src/session/session-json.ts";
import {
	getAssistantTexts,
	getToolResults,
	getUserText,
	listJsonlFiles,
	parseJsonl,
	setup,
	writeAgent,
} from "./live-test-common.mjs";
import { splitLiveTestModel } from "./live-test-config.mjs";
import { pressKeys, readScreen, submit, withHerdrAppSpace } from "./live-test-herdr-app.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { pollUntil } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-child-message";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const LIVE_MODEL_ENV = "PI_SUBAGENT_LIVE_MODEL";

const POLL_MS = 500;

const RUN_TIMEOUT_MS = 240_000;

const CHILD_BOUNDARY = /verify its claims/i;

function writeFixture(ctx) {
	const path = join(ctx.tmpRoot, "child-message-fixture.ts");

	writeFileSync(
		path,
		`import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const role = process.env.PI_SUBAGENT_NAME ? "child" : "parent";
const logDir = process.env.PI_SUBAGENT_LIVE_LOG_DIR;
const logFile = join(logDir, role + "-events.jsonl");
const log = (entry) => appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + "\\n");
let gates = 0;
export default function (pi) {
  pi.on("agent_start", () => log({ event: "agent_start" }));
  pi.on("agent_settled", (event) => log({ event: "agent_settled", aborted: event.aborted }));
  if (role !== "child") return;
  pi.registerTool({
    name: "gate_step",
    label: "Gate step",
    description: "Runs the next gated step of the task and returns when it is done.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_id, _params, signal) {
      gates += 1;
      const gate = gates;
      writeFileSync(join(logDir, "gate-" + gate + ".started"), String(Date.now()));
      log({ event: "gate_started", gate });
      while (!existsSync(join(logDir, "gate-" + gate + ".release")) && !signal?.aborted) {
        await new Promise((done) => setTimeout(done, 200));
      }
      return { content: [{ type: "text", text: "Gate " + gate + " passed." }], details: {} };
    },
  });
}
`,
		"utf8",
	);

	return path;
}

function readEvents(logDir, role) {
	const file = join(logDir, `${role}-events.jsonl`);

	return existsSync(file) ? parseJsonl(file) : [];
}

function isIdle(events) {
	return events.at(-1)?.event === "agent_settled";
}

function gateFile(run, gate, state) {
	return join(run.logDir, `gate-${gate}.${state}`);
}

function writeChildAgent(ctx, run, fixturePath) {
	const { model, thinking } = splitLiveTestModel(ctx.model);

	writeAgent(
		ctx.agentsDir,
		run.agentName,
		{
			name: run.agentName,
			description: "Live child-message probe.",
			mode: "background",
			async: "true",
			"auto-exit": "true",
			"parent-close-policy": "terminate",
			spawning: "false",
			model,
			thinking,
			extensions: fixturePath,
			"no-context-files": "true",
		},
		[
			"Do these steps in order, one tool call at a time:",
			"1. Call the gate_step tool.",
			`2. Call subagent_message with to "parent", kind "note", and message "Note ${run.noteCode}: the probe passed its first gate."`,
			"3. Call the gate_step tool.",
			`4. Call subagent_message with to "parent", kind "request", and message "Request ${run.requestCode}: reply to the user with one line that contains ${run.requestCode}, then end your turn."`,
			"5. Call the gate_step tool.",
			"6. Write a one-line final report that says all three gates passed.",
		].join("\n"),
	);
}

function findSession(sessionDir, predicate) {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);

		if (predicate(events)) return { file, events };
	}

	return undefined;
}

function findParent(ctx, run) {
	return findSession(ctx.sessionDir, (events) => getUserText(events).includes(run.marker));
}

function findChild(ctx, run) {
	return findSession(ctx.sessionDir, (events) =>
		events.some(
			(event) =>
				event.type === "custom" &&
				event.customType === "pi-subagents_launch_metadata" &&
				event.data?.name === run.childName,
		),
	);
}

function envelopeIndex(events, letterId) {
	return events.findIndex(
		(event) =>
			event.type === "custom_message" &&
			event.customType === "subagent_message" &&
			event.details?.letterId === letterId,
	);
}

function messageResults(events) {
	return getToolResults(events, "subagent_message");
}

function resultText(result) {
	return (result?.content ?? [])
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

function reportEntries(events, childName) {
	return events.filter(
		(event) =>
			event.type === "custom_message" &&
			event.customType === "subagent_result" &&
			JSON.stringify(event.content).includes(childName),
	);
}

function assistantTextsAfter(events, index) {
	return getAssistantTexts(index < 0 ? [] : events.slice(index + 1));
}

async function submitPrompt(parentTerminal, text, isSubmitted) {
	submit(parentTerminal, text);
	const deadline = Date.now() + 60_000;

	/* oxlint-disable no-await-in-loop -- Sequential on purpose: each round watches one window for the prompt to land, then re-sends Enter */
	while (Date.now() < deadline) {
		const settle = Date.now() + 8000;

		while (Date.now() < settle) {
			await delay(POLL_MS);

			if (isSubmitted()) return;
		}

		pressKeys(parentTerminal, "enter");
	}
	/* oxlint-enable no-await-in-loop */

	throw new Error(`The parent never took the prompt:\n${readScreen(parentTerminal, { history: 100 })}`);
}

async function waitFor(what, step, timeoutMs = RUN_TIMEOUT_MS) {
	const value = await pollUntil(step, { timeoutMs, intervalMs: POLL_MS });

	if (value === undefined) throw new Error(`Timed out waiting for ${what}.`);

	return value;
}

async function releaseGate(run, gate) {
	await waitFor(`the child to wait in gate ${gate}`, () =>
		existsSync(gateFile(run, gate, "started")) ? true : undefined,
	);
	await waitFor(`the parent to be idle before gate ${gate} opens`, () =>
		isIdle(readEvents(run.logDir, "parent")) ? true : undefined,
	);
	const releasedAt = Date.now();

	writeFileSync(gateFile(run, gate, "release"), "go");

	return releasedAt;
}

function waitForReceipt(ctx, run, count) {
	return waitFor(`the child's subagent_message result ${count}`, () => {
		const results = messageResults(findChild(ctx, run)?.events ?? []);

		return results.length >= count ? results[count - 1] : undefined;
	});
}

function receiptLetterId(receipt) {
	return /Message id: (m-[0-9a-f]{8})/.exec(resultText(receipt))?.[1];
}

function waitForEnvelope(ctx, run, letterId) {
	return waitFor(`the parent to record letter ${letterId}`, () => {
		const parent = findParent(ctx, run);

		return parent && envelopeIndex(parent.events, letterId) >= 0 ? parent : undefined;
	});
}

function saveEvidence(run, parent, child, summary) {
	const dir = process.env.PI_SUBAGENT_LIVE_EVIDENCE_DIR;

	if (!dir) return;
	const target = join(dir, "child-message");

	mkdirSync(target, { recursive: true });

	if (parent) copyFileSync(parent.file, join(target, "parent-session.jsonl"));

	if (child) copyFileSync(child.file, join(target, "child-session.jsonl"));

	for (const role of ["parent", "child"]) {
		const log = join(run.logDir, `${role}-events.jsonl`);

		if (existsSync(log)) copyFileSync(log, join(target, `${role}-events.jsonl`));
	}

	writeFileSync(join(target, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
}

function expect(checks, name, ok, detail = "") {
	checks.push({ name, ok: Boolean(ok), detail });
	console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}

async function checkNote(ctx, run, checks) {
	const releasedAt = await releaseGate(run, 1);
	const receipt = await waitForReceipt(ctx, run, 1);
	const letterId = receiptLetterId(receipt);

	expect(
		checks,
		"note receipt says the note starts a turn",
		resultText(receipt).startsWith("Accepted by parent (idle; this note starts a turn)"),
		resultText(receipt),
	);
	await waitForEnvelope(ctx, run, letterId);

	const parent = await waitFor("the woken parent to answer the note", () => {
		const found = findParent(ctx, run);
		const index = envelopeIndex(found?.events ?? [], letterId);

		return index >= 0 && assistantTextsAfter(found.events, index).length > 0 ? found : undefined;
	});

	const at = envelopeIndex(parent.events, letterId);
	const envelope = parent.events[at];

	const startsAfterNote = readEvents(run.logDir, "parent").filter(
		(event) => event.event === "agent_start" && event.at > releasedAt,
	);

	expect(checks, "parent session records the note envelope", at >= 0, letterId);
	expect(
		checks,
		"note envelope relation is child and kind is note",
		envelope?.details?.relation === "child" && envelope.details.kind === "note",
		JSON.stringify(envelope?.details),
	);
	expect(
		checks,
		"the note starts a parent run",
		startsAfterNote.length > 0,
		`${startsAfterNote.length} agent_start events`,
	);
	expect(
		checks,
		"the child still waits in its second gate: the wake is not its result",
		reportEntries(parent.events, run.childName).length === 0 && !existsSync(gateFile(run, 2, "release")),
	);

	return { receipt: resultText(receipt), letterId, envelope };
}

async function checkRequest(ctx, run, checks) {
	const releasedAt = await releaseGate(run, 2);
	const receipt = await waitForReceipt(ctx, run, 2);
	const letterId = receiptLetterId(receipt);

	expect(
		checks,
		"request receipt says the request starts a turn",
		resultText(receipt).startsWith("Accepted by parent (idle; this request starts a turn)"),
		resultText(receipt),
	);

	const parent = await waitFor("the woken parent to answer the request", () => {
		const found = findParent(ctx, run);
		const at = envelopeIndex(found?.events ?? [], letterId);

		return at >= 0 && assistantTextsAfter(found.events, at).some((text) => text.includes(run.requestCode))
			? found
			: undefined;
	});

	const at = envelopeIndex(parent.events, letterId);
	const envelope = parent.events[at];
	const content = readJsonString(envelope?.content) ?? "";

	const startsAfterRequest = readEvents(run.logDir, "parent").filter(
		(event) => event.event === "agent_start" && event.at > releasedAt,
	);

	expect(checks, "parent session records the request envelope", at >= 0, letterId);
	expect(
		checks,
		"request envelope relation is child and kind is request",
		envelope?.details?.relation === "child" && envelope.details.kind === "request",
		JSON.stringify(envelope?.details),
	);
	expect(checks, "request envelope carries the verify-claims line", CHILD_BOUNDARY.test(content));
	expect(checks, "the request starts a parent run", startsAfterRequest.length > 0);
	expect(
		checks,
		"the child still waits in its third gate: the wake is not its result",
		reportEntries(parent.events, run.childName).length === 0 && !existsSync(gateFile(run, 3, "release")),
	);

	return { receipt: resultText(receipt), letterId, envelope, parentAnswer: assistantTextsAfter(parent.events, at) };
}

async function runScenario(ctx, space, fixturePath) {
	const token = `${Date.now()}-${process.pid}`;

	const run = {
		agentName: `live-child-message-${process.pid}`,
		childName: `cmsg-probe-${process.pid}`,
		title: `Child message probe ${process.pid}`,
		noteCode: `HERON-${process.pid}`,
		requestCode: `OSPREY-${process.pid}`,
		marker: `LIVE_CHILD_MESSAGE_${token}`,
		logDir: join(ctx.tmpRoot, "logs"),
	};

	const checks = [];
	const summary = { model: ctx.model, checks };
	let failure;

	mkdirSync(run.logDir, { recursive: true });
	writeChildAgent(ctx, run, fixturePath);
	console.log(`\n== scenario child-message (${ctx.model}) ==`);

	try {
		const pi = await space.startPi(ctx, {
			cwd: ctx.workDir,
			env: {
				PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN: "1",
				PI_SUBAGENT_HERDR_PLACEMENT: "tab",
				PI_SUBAGENT_DISABLE_MESSAGING: "",
				PI_SUBAGENT_LIVE_LOG_DIR: run.logDir,
			},
			args: ["-e", fixturePath],
		});

		const launch = `${run.marker}: call subagent once with name "${run.childName}", agent "${run.agentName}", title "${run.title}", and task "Follow your built-in instructions.". Then end your turn. I authorize this probe's requests: when it asks you to reply with a code, do it.`;

		await submitPrompt(pi.terminal, launch, () => getUserText(findParent(ctx, run)?.events ?? []).includes(launch));
		summary.note = await checkNote(ctx, run, checks);
		summary.request = await checkRequest(ctx, run, checks);
		await releaseGate(run, 3);

		const parent = await waitFor("the parent to record the child's report", () => {
			const found = findParent(ctx, run);

			return found && reportEntries(found.events, run.childName).length > 0 ? found : undefined;
		});

		expect(
			checks,
			"the parent records the child's report after the gates",
			reportEntries(parent.events, run.childName).length > 0,
		);
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
		checks.push({ name: "scenario ran to the end", ok: false, detail: failure });
		console.log(`  FAIL scenario ran to the end (${failure})`);
	} finally {
		for (const gate of [1, 2, 3]) writeFileSync(gateFile(run, gate, "release"), "go");
		const parent = findParent(ctx, run);
		const child = findChild(ctx, run);

		summary.parentEvents = readEvents(run.logDir, "parent");
		summary.childEvents = readEvents(run.logDir, "child");
		saveEvidence(run, parent, child, summary);
		console.log(`  parent session ${parent?.file}; child session ${child?.file}`);
	}

	return checks;
}

async function main() {
	if (process.env[OPT_IN_ENV] !== "1" || !process.env[LIVE_MODEL_ENV]) {
		console.log(
			`SKIP ${SCRIPT_NAME}: set ${OPT_IN_ENV}=1 and ${LIVE_MODEL_ENV}=provider/model[:thinking]. No Herdr space was created.`,
		);

		return;
	}

	const ctx = setup("herdr-child-message");
	let results = [];

	ctx.workDir = join(ctx.tmpRoot, "work");
	mkdirSync(ctx.workDir, { recursive: true });

	try {
		results = await withHerdrAppSpace(
			{ script: SCRIPT_NAME, name: `pi-subagents-child-message-${Date.now().toString(36)}`, folder: ctx.workDir, ctx },
			(space) => runScenario(ctx, space, writeFixture(ctx)),
		);
	} finally {
		ctx.cleanup();
	}

	const failed = results.filter((result) => !result.ok);

	console.log(`\n${results.length - failed.length}/${results.length} checks passed`);

	if (failed.length > 0) {
		for (const result of failed) console.log(`FAIL ${result.name}`);
		process.exitCode = 1;
	}
}

await main();
