#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
import {
	closePaneOf,
	descendantTerminals,
	isShownPane,
	pressKeys,
	readScreen,
	submit,
	terminalFacts,
	terminalStatus,
	withHerdrAppSpace,
} from "./live-test-herdr-app.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { holdsFor, pollUntil, waitForAge } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-parent-message";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const LIVE_MODEL_ENV = "PI_SUBAGENT_LIVE_MODEL";

const SCENARIOS = ["background-note", "interactive-wake"];

const POLL_MS = 500;

const RUN_TIMEOUT_MS = 240_000;

const SLOW_STEP_MS = 90_000;

const NOTE_QUIET_WINDOW_MS = 20_000;

const TOOL_AGE_BEFORE_SEND_MS = 2000;

function writeFixture(ctx) {
	const path = join(ctx.tmpRoot, "parent-message-fixture.ts");

	writeFileSync(
		path,
		`import { appendFileSync } from "node:fs";
import { join } from "node:path";
const role = process.env.PI_SUBAGENT_NAME ? "child" : "parent";
const logFile = join(process.env.PI_SUBAGENT_LIVE_LOG_DIR, role + "-events.jsonl");
const log = (entry) => appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + "\\n");
export default function (pi) {
  pi.on("agent_start", () => log({ event: "agent_start" }));
  pi.on("agent_settled", (event) => log({ event: "agent_settled", aborted: event.aborted }));
  if (role !== "child") return;
  pi.registerTool({
    name: "slow_step",
    label: "Slow step",
    description: "Runs the slow step of the task and reports when it is done.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_id, _params, signal) {
      log({ event: "slow_step_started" });
      await new Promise((done) => {
        const timer = setTimeout(done, Number(process.env.PI_SUBAGENT_LIVE_SLOW_STEP_MS));
        signal?.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
      });
      return { content: [{ type: "text", text: "Slow step done." }], details: {} };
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

function writeChildAgent(ctx, scenario, fixturePath) {
	const { model, thinking } = splitLiveTestModel(ctx.model);
	const background = scenario.name === "background-note";

	writeAgent(
		ctx.agentsDir,
		scenario.agentName,
		{
			name: scenario.agentName,
			description: `Live parent-message probe (${scenario.name}).`,
			mode: background ? "background" : "interactive",
			async: "true",
			"auto-exit": background ? "true" : "false",
			"parent-close-policy": "terminate",
			spawning: "false",
			model,
			thinking,
			extensions: fixturePath,
			"no-context-files": "true",
		},
		background
			? "Call the slow_step tool exactly once. When it returns, write a one-line final report that says the slow step is done."
			: `Reply with exactly ${scenario.readyText} and end your turn. Then wait: your parent will send you messages. Call subagent_done only when a message from your parent tells you to finish.`,
	);
}

function findSession(sessionDir, predicate) {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);

		if (predicate(events)) return { file, events };
	}

	return undefined;
}

function findParent(ctx, marker) {
	return findSession(ctx.sessionDir, (events) => getUserText(events).includes(marker));
}

function findChild(ctx, childName) {
	return findSession(ctx.sessionDir, (events) =>
		events.some(
			(event) =>
				event.type === "custom" &&
				event.customType === "pi-subagents_launch_metadata" &&
				event.data?.name === childName,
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

async function prompt(ctx, run, text) {
	await waitFor("the parent to be idle before the next step", () =>
		isIdle(readEvents(run.logDir, "parent")) || readEvents(run.logDir, "parent").length === 0 ? true : undefined,
	);
	await submitPrompt(run.parentTerminal, text, () =>
		getUserText(findParent(ctx, run.marker)?.events ?? []).includes(text),
	);
}

async function sendThroughParent(ctx, run, kind, body) {
	const before = messageResults(findParent(ctx, run.marker)?.events ?? []).length;

	await prompt(
		ctx,
		run,
		`Call subagent_message once with to "${run.scenario.childName}", kind "${kind}", and message "${body}". Do nothing else, and end your turn after the tool returns.`,
	);

	return waitFor(`the parent's subagent_message ${kind} result`, () => {
		const results = messageResults(findParent(ctx, run.marker)?.events ?? []);

		return results.length > before ? results.at(-1) : undefined;
	});
}

function saveEvidence(ctx, run, parent, child, summary) {
	const dir = process.env.PI_SUBAGENT_LIVE_EVIDENCE_DIR;

	if (!dir) return;
	const target = join(dir, run.scenario.name);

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

async function backgroundNote(ctx, run, checks) {
	const code = `HERON-${process.pid}`;

	await prompt(
		ctx,
		run,
		`${run.marker}: call subagent once with name "${run.scenario.childName}", agent "${run.scenario.agentName}", title "${run.scenario.title}", and task "Follow your built-in instructions.". Then end your turn.`,
	);

	const slowStep = await waitFor("the child to open slow_step", () =>
		readEvents(run.logDir, "child").find((event) => event.event === "slow_step_started"),
	);

	await waitForAge(slowStep.at, TOOL_AGE_BEFORE_SEND_MS);

	const receipt = await sendThroughParent(
		ctx,
		run,
		"note",
		`Change of plan: end your final report with the code word ${code}.`,
	);

	expect(checks, "parent receipt is accepted", receipt.details?.verdict === "accepted", resultText(receipt));
	expect(
		checks,
		"parent receipt names the open tool and its age",
		/\(running slow_step for \d+s\)/.test(resultText(receipt)),
	);

	const parent = await waitFor("the parent to record the child's report", () => {
		const found = findParent(ctx, run.marker);

		return found && reportEntries(found.events, run.scenario.childName).length > 0 ? found : undefined;
	});

	const child = findChild(ctx, run.scenario.childName);
	const at = envelopeIndex(child?.events ?? [], receipt.details?.messageId);
	const envelope = child?.events[at];
	const childFinal = assistantTextsAfter(child?.events ?? [], at);
	const report = JSON.stringify(reportEntries(parent.events, run.scenario.childName).map((entry) => entry.content));

	const parentWroteCodeFirst =
		getAssistantTexts(parent.events).some((text) => text.includes(code)) && !report.includes(code);

	expect(checks, "child session records the envelope with the letter id", at >= 0, receipt.details?.messageId);
	expect(checks, "envelope relation is parent", envelope?.details?.relation === "parent");
	expect(
		checks,
		"child final report follows the note",
		childFinal.some((text) => text.includes(code)),
		code,
	);
	expect(checks, "parent surfaces the child's report with the code word", report.includes(code));

	return {
		parent,
		child,
		summary: {
			receipt: resultText(receipt),
			letterId: receipt.details?.messageId,
			envelope,
			childFinal,
			outcome: parentWroteCodeFirst ? "duplicate" : report.includes(code) ? "clean_yield" : "auxiliary",
		},
	};
}

async function interactiveWake(ctx, run, checks) {
	const noteCode = `OSPREY-${process.pid}`;
	const requestCode = `PLOVER-${process.pid}`;

	await prompt(
		ctx,
		run,
		`${run.marker}: call subagent once with name "${run.scenario.childName}", agent "${run.scenario.agentName}", title "${run.scenario.title}", and task "Follow your built-in instructions.". Then end your turn.`,
	);
	await waitFor("the interactive child to reply and go idle", () => {
		const child = findChild(ctx, run.scenario.childName);
		const ready = child && getAssistantTexts(child.events).some((text) => text.includes(run.scenario.readyText));

		return ready && isIdle(readEvents(run.logDir, "child")) ? true : undefined;
	});
	const idleSince = Date.now();
	const note = await sendThroughParent(ctx, run, "note", `Remember the code word ${noteCode}; you will need it later.`);

	expect(
		checks,
		"note receipt is accepted and says the child is idle",
		note.details?.verdict === "accepted" && /\(idle/.test(resultText(note)),
		resultText(note),
	);
	await holdsFor(
		() => {
			const child = findChild(ctx, run.scenario.childName);
			const at = envelopeIndex(child?.events ?? [], note.details?.messageId);

			const started = readEvents(run.logDir, "child").some(
				(event) => event.event === "agent_start" && event.at > idleSince,
			);

			return !started && assistantTextsAfter(child?.events ?? [], at).length === 0;
		},
		{ windowMs: NOTE_QUIET_WINDOW_MS, intervalMs: POLL_MS },
	);
	const quiet = findChild(ctx, run.scenario.childName);
	const noteAt = envelopeIndex(quiet?.events ?? [], note.details?.messageId);

	const startsAfterNote = readEvents(run.logDir, "child").filter(
		(event) => event.event === "agent_start" && event.at > idleSince,
	);

	expect(checks, "child session records the note envelope", noteAt >= 0, note.details?.messageId);
	expect(
		checks,
		"the note starts no run in the quiet window",
		startsAfterNote.length === 0,
		`${startsAfterNote.length} agent_start events`,
	);
	expect(
		checks,
		"no assistant message follows the note",
		assistantTextsAfter(quiet?.events ?? [], noteAt).length === 0,
	);
	const requestSentAt = Date.now();

	const request = await sendThroughParent(
		ctx,
		run,
		"request",
		`Reply with ${requestCode} and the code word from my earlier note, then end your turn.`,
	);

	expect(
		checks,
		"request receipt is accepted and says it starts a turn",
		request.details?.verdict === "accepted" && /starts a turn/.test(resultText(request)),
		resultText(request),
	);

	const child = await waitFor("the woken child to answer the request", () => {
		const found = findChild(ctx, run.scenario.childName);
		const at = envelopeIndex(found?.events ?? [], request.details?.messageId);

		return at >= 0 && assistantTextsAfter(found.events, at).some((text) => text.includes(requestCode))
			? found
			: undefined;
	});

	const parent = findParent(ctx, run.marker);
	const requestAt = envelopeIndex(child.events, request.details?.messageId);
	const answer = assistantTextsAfter(child.events, requestAt);

	const startsAfterRequest = readEvents(run.logDir, "child").filter(
		(event) => event.event === "agent_start" && event.at >= requestSentAt,
	);

	expect(checks, "child session records the request envelope", requestAt > noteAt, request.details?.messageId);
	expect(checks, "the request starts a run", startsAfterRequest.length > 0);
	expect(
		checks,
		"the child answers the request",
		answer.some((text) => text.includes(requestCode)),
		requestCode,
	);
	expect(
		checks,
		"the child read the earlier note at its next turn",
		answer.some((text) => text.includes(noteCode)),
		noteCode,
	);

	return {
		parent,
		child,
		summary: {
			noteReceipt: resultText(note),
			requestReceipt: resultText(request),
			noteLetterId: note.details?.messageId,
			requestLetterId: request.details?.messageId,
			childAnswer: answer,
			childEvents: readEvents(run.logDir, "child"),
		},
	};
}

const RUNNERS = { "background-note": backgroundNote, "interactive-wake": interactiveWake };

async function endParent(pi) {
	for (const address of descendantTerminals(pi.terminal)) {
		if (isShownPane(terminalFacts(address))) closePaneOf(address);
	}

	if (terminalStatus(pi.terminal) !== "idle") {
		pressKeys(pi.terminal, "esc");
		await pollUntil(() => (terminalStatus(pi.terminal) === "idle" ? true : undefined), {
			timeoutMs: 30_000,
			intervalMs: POLL_MS,
		});
	}

	submit(pi.terminal, "/quit");
	const exitCode = await pi.exited(30_000);

	if (exitCode !== 0) console.log(`  the parent Pi exited with ${exitCode}`);
}

async function runScenario(ctx, space, fixturePath, name) {
	const token = `${Date.now()}-${process.pid}`;

	const scenario = {
		name,
		agentName: `live-message-${name}-${process.pid}`,
		childName: `msg-${name.split("-").at(-1)}-${process.pid}`,
		readyText: `CHILD_READY_${token}`,
		title: `Parent message probe ${process.pid}`,
	};

	const run = {
		scenario,
		marker: `LIVE_PARENT_MESSAGE_${name}_${token}`,
		logDir: join(ctx.tmpRoot, `logs-${name}`),
		parentTerminal: "",
	};

	const checks = [];

	mkdirSync(run.logDir, { recursive: true });
	writeChildAgent(ctx, scenario, fixturePath);
	console.log(`\n== scenario ${name} (${ctx.model}) ==`);
	let pi;

	try {
		const { terminal } = await space.newTab(name);

		pi = await space.startPi(ctx, {
			terminal,
			cwd: ctx.workDir,
			env: {
				PI_SUBAGENT_HERDR_PLACEMENT: "tab",
				PI_SUBAGENT_DISABLE_MESSAGING: "",
				PI_SUBAGENT_LIVE_LOG_DIR: run.logDir,
				PI_SUBAGENT_LIVE_SLOW_STEP_MS: String(SLOW_STEP_MS),
			},
			args: ["-e", fixturePath],
		});
		run.parentTerminal = pi.terminal;
		const { parent, child, summary } = await RUNNERS[name](ctx, run, checks);

		saveEvidence(ctx, run, parent, child, { model: ctx.model, scenario: name, checks, ...summary });
		console.log(`  parent session ${parent?.file}; child session ${child?.file}`);
	} catch (error) {
		checks.push({
			name: "scenario ran to the end",
			ok: false,
			detail: error instanceof Error ? error.message : String(error),
		});
		console.log(`  FAIL scenario ran to the end (${error instanceof Error ? error.message : String(error)})`);
		saveEvidence(ctx, run, findParent(ctx, run.marker), findChild(ctx, scenario.childName), {
			model: ctx.model,
			scenario: name,
			checks,
		});
	} finally {
		if (pi) {
			await endParent(pi).catch((error) => {
				console.log(`  could not end the parent Pi: ${error instanceof Error ? error.message : String(error)}`);
			});
		}
	}

	for (const check of checks) check.scenario = name;

	return checks;
}

async function main() {
	if (process.env[OPT_IN_ENV] !== "1" || !process.env[LIVE_MODEL_ENV]) {
		console.log(
			`SKIP ${SCRIPT_NAME}: set ${OPT_IN_ENV}=1 and ${LIVE_MODEL_ENV}=provider/model[:thinking]. No Herdr space was created.`,
		);

		return;
	}

	const names = process.argv.slice(2);

	for (const name of names) {
		if (!SCENARIOS.includes(name))
			throw new Error(`Unknown scenario ${JSON.stringify(name)}; choose from ${SCENARIOS.join(", ")}.`);
	}

	const ctx = setup("herdr-parent-message");
	const results = [];

	ctx.workDir = join(ctx.tmpRoot, "work");
	mkdirSync(ctx.workDir, { recursive: true });

	try {
		const fixturePath = writeFixture(ctx);

		await withHerdrAppSpace(
			{ script: SCRIPT_NAME, name: `pi-subagents-parent-message-${Date.now().toString(36)}`, folder: ctx.workDir, ctx },
			async (space) => {
				for (const name of names.length > 0 ? names : SCENARIOS) {
					// oxlint-disable-next-line no-await-in-loop -- Scenarios share one test space and one config root; they run one after another, each in its own tab
					results.push(...(await runScenario(ctx, space, fixturePath, name)));
				}
			},
		);
	} finally {
		ctx.cleanup();
	}

	const failed = results.filter((result) => !result.ok);

	console.log(`\n${results.length - failed.length}/${results.length} checks passed`);

	if (failed.length > 0) {
		for (const result of failed) console.log(`FAIL [${result.scenario}] ${result.name}`);
		process.exitCode = 1;
	}
}

await main();
