#!/usr/bin/env node
/**
 * Live smoke for a mixed batch in the real Herdr app: a TUI parent Pi in a test space launches two async background
 * children and one blocking interactive child in one tool-call batch. The batch is a barrier (README "Mixed sync and
 * async batches"): every child's result comes back as a tool result, the parent does no assistant work while the
 * blocking child runs and replies only after all three. The blocking child opens a pane, the background children run in
 * hidden terminals, and every child terminal closes afterwards.
 *
 * Opt in with PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and name a model with PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking].
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAssistantTexts, getUserText, listJsonlFiles, parseJsonl, setup } from "./live-test-common.mjs";
import { liveThinkingLine, splitLiveTestModel } from "./live-test-config.mjs";
import { requireLiveWindowOptIn } from "./live-test-guard.mjs";
import {
	createDescendantLog,
	isShownPane,
	readScreen,
	submit,
	waitFor,
	withHerdrAppSpace,
} from "./live-test-herdr-app.mjs";
import { pollUntil } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-e2e-live-mix-blocking";

const RUN_TIMEOUT_MS = 240_000;

requireLiveWindowOptIn(SCRIPT_NAME);

const ctx = setup("live-mix");

const workDir = join(ctx.tmpRoot, "work");

const parentSystemPrompt = [
	"You are running an automated live test.",
	"Follow the user-specified tool sequence literally.",
	"When instructed to reply with an exact marker, your entire assistant message must be only that marker: no preface, no summary, no markdown, no quotes, no extra lines.",
	"Do not start extra tools or extra subagents beyond the requested sequence.",
].join(" ");

const prompt = [
	"The subagent tool is available in this session.",
	"Use exactly this sequence in one assistant message/tool-call batch before replying.",
	'First call subagent with agent: "live-mix-async-a", name: "mix-async-a", title: "Mix async A smoke test", task: "Follow your exact built-in instructions.".',
	'Second call subagent with agent: "live-e2e-mix-blocking", name: "mix-blocking-child", title: "Mix blocking child smoke test", task: "Follow your exact built-in instructions.".',
	'Third call subagent with agent: "live-mix-async-b", name: "mix-async-b", title: "Mix async B smoke test", task: "Follow your exact built-in instructions.".',
	'After all three tools return, reply with exactly "LIVE_E2E_MIX_OK" and nothing else.',
	"Do not call any other tools.",
].join(" ");

function writeAgents() {
	const agentsDir = join(workDir, ".pi", "agents");
	const model = splitLiveTestModel(ctx.model).model;
	const thinking = liveThinkingLine(ctx.model);
	mkdirSync(agentsDir, { recursive: true });

	writeFileSync(
		join(agentsDir, "live-mix-async-a.md"),
		`---\nname: live-mix-async-a\ndescription: Live async mix smoke test agent A.\nmodel: ${model}\n${thinking}system-prompt: replace\nauto-exit: true\nmode: background\nspawning: false\nextensions: none\ntools: bash\n---\n\nFirst run a bash command exactly \`sleep 2\`.\nThen reply with exactly \`LIVE_MIX_ASYNC_A_OK\`.`,
		"utf8",
	);
	writeFileSync(
		join(agentsDir, "live-mix-async-b.md"),
		`---\nname: live-mix-async-b\ndescription: Live async mix smoke test agent B.\nmodel: ${model}\n${thinking}system-prompt: replace\nauto-exit: true\nmode: background\nspawning: false\nextensions: none\ntools: bash\n---\n\nFirst run a bash command exactly \`sleep 6\`.\nThen reply with exactly \`LIVE_MIX_ASYNC_B_OK\`.`,
		"utf8",
	);
	writeFileSync(
		join(agentsDir, "live-e2e-mix-blocking.md"),
		`---\nname: live-e2e-mix-blocking\ndescription: Live blocking mix smoke test agent.\nmodel: ${model}\n${thinking}system-prompt: replace\nauto-exit: true\nmode: interactive\nasync: false\nspawning: false\nextensions: none\ntools: bash\n---\n\nFirst run a bash command exactly \`sleep 4\`. Do not call read_artifact or any other tool.\nThen reply with exactly \`LIVE_MIX_BLOCKING_OK\`.`,
		"utf8",
	);
}

function findAssistantTextEvent(events, text) {
	return events.find(
		(event) =>
			event.type === "message" &&
			event.message?.role === "assistant" &&
			(event.message.content ?? []).some((part) => part.type === "text" && part.text.trim() === text),
	);
}

function findLastAssistantTextEvent(events) {
	for (let i = events.length - 1; i >= 0; i--) {
		const event = events[i];

		if (event.type !== "message" || event.message?.role !== "assistant") continue;
		const textPart = (event.message.content ?? []).find((part) => part.type === "text" && part.text.trim().length > 0);

		if (textPart) return event;
	}

	return null;
}

function getSubagentResults(events) {
	return events
		.filter(
			(event) =>
				event.type === "message" && event.message?.role === "toolResult" && event.message.toolName === "subagent",
		)
		.map((event) => event.message);
}

function getParentEvents() {
	for (const file of listJsonlFiles(ctx.sessionDir)) {
		const events = parseJsonl(file);

		if (getUserText(events).includes("LIVE_E2E_MIX_OK")) return { file, events };
	}

	return undefined;
}

async function waitForPath(path, timeoutMs = 15_000) {
	await pollUntil(() => (path && existsSync(path) ? true : undefined), { timeoutMs, intervalMs: 250 });

	return !!path && existsSync(path);
}

function resolvedDetails(resultMessage) {
	return resultMessage.details ?? {};
}

function assertAsyncChildAwaited(details) {
	if (details.status !== "completed" || details.deliveryState !== "awaited") {
		throw new Error("Expected async child in mixed batch to return awaited completed result.");
	}

	if (details.mode !== "background") {
		throw new Error("Expected async child to run in background mode.");
	}

	if (details.async !== true) {
		throw new Error("Expected async child metadata to remain non-blocking async.");
	}
}

function assertBlockingChildAwaited(details) {
	if (details.status !== "completed" || details.deliveryState !== "awaited" || details.async !== false) {
		throw new Error("Expected blocking child to return awaited completed result.");
	}
}

async function assertSessionFileReady(details, label) {
	if (!details.sessionFile || !(await waitForPath(details.sessionFile))) {
		throw new Error(`${label} missing sessionFile.`);
	}
}

function findSubagentResultEvent(events, name) {
	return events.find(
		(event) =>
			event.type === "message" &&
			event.message?.role === "toolResult" &&
			event.message.toolName === "subagent" &&
			event.message.details?.name === name,
	);
}

function findMixedProtocolEvents(events) {
	const blockingLaunchEvent = events.find(
		(event) =>
			event.type === "message" &&
			event.message?.role === "assistant" &&
			(event.message.content ?? []).some(
				(part) => part.type === "toolCall" && part.name === "subagent" && part.arguments?.name === "mix-blocking-child",
			),
	);

	return {
		blockingLaunchEvent,
		blockingResultEvent: findSubagentResultEvent(events, "mix-blocking-child"),
		asyncAResultEvent: findSubagentResultEvent(events, "mix-async-a"),
		asyncBResultEvent: findSubagentResultEvent(events, "mix-async-b"),
		parentFinalEvent: findAssistantTextEvent(events, "LIVE_E2E_MIX_OK"),
	};
}

function assertMixedProtocolComplete(protocol) {
	if (
		!protocol.blockingLaunchEvent ||
		!protocol.blockingResultEvent ||
		!protocol.asyncAResultEvent ||
		!protocol.asyncBResultEvent ||
		!protocol.parentFinalEvent
	) {
		throw new Error("Missing mixed launch/result/final parent events.");
	}
}

function assertParentIdleDuringBlocking(events, protocol) {
	const assistantDuringBlocking = events.filter(
		(event) =>
			event.type === "message" &&
			event.message?.role === "assistant" &&
			event.timestamp > protocol.blockingLaunchEvent.timestamp &&
			event.timestamp < protocol.blockingResultEvent.timestamp,
	);

	if (assistantDuringBlocking.length > 0) {
		throw new Error("Parent did extra assistant work during the blocking turn.");
	}

	for (const resultEvent of [protocol.blockingResultEvent, protocol.asyncAResultEvent, protocol.asyncBResultEvent]) {
		if (protocol.parentFinalEvent.timestamp < resultEvent.timestamp) {
			throw new Error("Parent replied before every mixed-batch child completed.");
		}
	}
}

function hasFinalAssistantText(events, marker) {
	return Boolean(findAssistantTextEvent(events, marker) ?? findLastAssistantTextEvent(events));
}

function findFinalAssistantEvent(events, marker) {
	return findAssistantTextEvent(events, marker) ?? findLastAssistantTextEvent(events);
}

function assertAsyncChildFinished(finalEvent, label) {
	if (!finalEvent) {
		throw new Error(`${label} never finished.`);
	}
}

async function assertAsyncChildrenSettled(asyncADetails, asyncBDetails, blockingDetails, mixDeadline, terminalsClosed) {
	const blockingEvents = parseJsonl(blockingDetails.sessionFile);

	if (!getAssistantTexts(blockingEvents).some((text) => text.includes("LIVE_MIX_BLOCKING_OK"))) {
		throw new Error("Blocking child did not finish correctly.");
	}

	await pollUntil(
		() =>
			hasFinalAssistantText(parseJsonl(asyncADetails.sessionFile), "LIVE_MIX_ASYNC_A_OK") &&
			hasFinalAssistantText(parseJsonl(asyncBDetails.sessionFile), "LIVE_MIX_ASYNC_B_OK")
				? true
				: undefined,
		{ timeoutMs: Math.max(0, mixDeadline - Date.now()), intervalMs: 500 },
	);

	assertAsyncChildFinished(
		findFinalAssistantEvent(parseJsonl(asyncADetails.sessionFile), "LIVE_MIX_ASYNC_A_OK"),
		"Async child A",
	);
	assertAsyncChildFinished(
		findFinalAssistantEvent(parseJsonl(asyncBDetails.sessionFile), "LIVE_MIX_ASYNC_B_OK"),
		"Async child B",
	);

	if (!(await terminalsClosed())) {
		throw new Error("The mixed batch's child terminals did not close.");
	}
}

/** The interactive child must be a pane; the background children must be hidden terminals. */
function assertChildPlacement(log, blockingDetails) {
	const seen = [...log.entries.values()].map((entry) => ({ name: entry.first.name, shown: isShownPane(entry.first) }));
	const panes = seen.filter((entry) => entry.shown);
	const hidden = seen.filter((entry) => !entry.shown);

	if (panes.length !== 1 || hidden.length !== 2) {
		throw new Error(
			`Expected one pane (the blocking child) and two hidden terminals (the async children), saw ${JSON.stringify(seen)} for blocking child ${blockingDetails.id}.`,
		);
	}
}

async function main() {
	writeAgents();
	const deadline = Date.now() + RUN_TIMEOUT_MS;

	await withHerdrAppSpace({ script: SCRIPT_NAME, name: "live-mix", folder: workDir, ctx }, async (space) => {
		const pi = await space.startPi(ctx, { cwd: workDir, args: ["--append-system-prompt", parentSystemPrompt] });
		const log = createDescendantLog(pi.terminal);
		submit(pi.terminal, prompt);

		const terminalsClosed = () =>
			pollUntil(() => (log.update().length === 0 ? true : undefined), { timeoutMs: 15_000, intervalMs: 250 });

		const blockingId = await waitFor(
			async () => {
				log.update();
				const parent = getParentEvents();

				if (!parent) return undefined;
				const subagentResults = getSubagentResults(parent.events);
				const asyncA = subagentResults.find((message) => message.details?.name === "mix-async-a");
				const asyncB = subagentResults.find((message) => message.details?.name === "mix-async-b");
				const blocking = subagentResults.find((message) => message.details?.name === "mix-blocking-child");

				if (!asyncA || !asyncB || !blocking || !getAssistantTexts(parent.events).includes("LIVE_E2E_MIX_OK")) {
					return undefined;
				}

				const asyncADetails = resolvedDetails(asyncA);
				const asyncBDetails = resolvedDetails(asyncB);
				const blockingDetails = resolvedDetails(blocking);

				assertAsyncChildAwaited(asyncADetails);
				assertAsyncChildAwaited(asyncBDetails);
				assertBlockingChildAwaited(blockingDetails);

				await assertSessionFileReady(blockingDetails, "Blocking child");
				await assertSessionFileReady(asyncADetails, "Async child A");
				await assertSessionFileReady(asyncBDetails, "Async child B");
				assertChildPlacement(log, blockingDetails);

				const protocol = findMixedProtocolEvents(parent.events);

				assertMixedProtocolComplete(protocol);
				assertParentIdleDuringBlocking(parent.events, protocol);

				await assertAsyncChildrenSettled(asyncADetails, asyncBDetails, blockingDetails, deadline, terminalsClosed);
				console.log(
					`parent ${parent.file}; children ${[blockingDetails, asyncADetails, asyncBDetails].map((details) => details.sessionFile).join(", ")}`,
				);

				return blockingDetails.id;
			},
			Math.max(0, deadline - Date.now()),
			"the mixed batch's LIVE_E2E_MIX_OK",
		).catch((error) => {
			throw new Error(
				`${error.message}\nPrompt: ${prompt}\nParent screen:\n${readScreen(pi.terminal, { history: 60 })}`,
				{
					cause: error,
				},
			);
		});

		submit(pi.terminal, "/quit");
		await pi.exited(30_000);
		console.log(`live mix ok: ${blockingId}`);
	});
}

try {
	await main();
} finally {
	ctx.cleanup();
}
