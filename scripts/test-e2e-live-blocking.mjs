#!/usr/bin/env node
/**
 * Live smoke for a blocking interactive child in the real Herdr app: a TUI parent Pi in a test space launches one
 * `mode: interactive`, `async: false` child. The child must open as a pane, the parent must do no other assistant work
 * until the tool returns, the child must finish its task, and its terminal must close afterwards.
 *
 * Opt in with PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and name a model with PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking].
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	getAssistantTexts,
	getToolResults,
	getUserText,
	listJsonlFiles,
	parseJsonl,
	setup,
} from "./live-test-common.mjs";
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

const SCRIPT_NAME = "test-e2e-live-blocking";

const RUN_TIMEOUT_MS = 180_000;

requireLiveWindowOptIn(SCRIPT_NAME);

const ctx = setup("live-blocking");

const prompt = [
	"The subagent tool is available in this session.",
	"Use exactly this sequence.",
	'Call subagent with name "live-blocking-child", agent "live-e2e-blocking", title "Live blocking child check", task "Follow your exact built-in instructions.".',
	'After the tool returns, reply with exactly "LIVE_E2E_BLOCKING_OK" and nothing else.',
	"Do not call any other tools.",
].join(" ");

function getParentEvents() {
	for (const file of listJsonlFiles(ctx.sessionDir)) {
		const events = parseJsonl(file);

		if (getUserText(events).includes("LIVE_E2E_BLOCKING_OK")) return { file, events };
	}

	return undefined;
}

function assertBlockingResultDetails(details) {
	if (details.status !== "completed") {
		throw new Error(`Expected completed blocking result, got ${details.status ?? "missing"}.`);
	}

	if (details.deliveryState !== "awaited") {
		throw new Error(`Expected awaited blocking result, got ${details.deliveryState ?? "missing"}.`);
	}

	if (details.async !== false) throw new Error(`Expected async false, got ${details.async ?? "missing"}.`);

	if (!details.sessionFile || !existsSync(details.sessionFile)) throw new Error("Blocking result missing sessionFile.");
}

function assertParentIdleDuringBlocking(events) {
	// Several assistant messages are fine when they only carry tool calls (a model retrying a name format); a text-only
	// message other than the expected reply is extra work.
	const textOnly = events
		.filter((event) => event.type === "message" && event.message?.role === "assistant")
		.filter((message) => {
			const parts = message.message?.content ?? [];
			const hasToolCall = parts.some((part) => part.type === "toolCall");
			const texts = parts.filter((part) => part.type === "text").map((part) => part.text?.trim());

			return !hasToolCall && texts.length > 0 && !texts.includes("LIVE_E2E_BLOCKING_OK");
		});

	if (textOnly.length > 0) {
		throw new Error(
			`Parent did extra assistant work during the blocking turn: ${textOnly.map((message) => JSON.stringify(message.message?.content)).join(", ")}`,
		);
	}
}

async function main() {
	const { model } = splitLiveTestModel(ctx.model);
	const workDir = join(ctx.tmpRoot, "work");
	mkdirSync(workDir, { recursive: true });
	writeFileSync(
		join(ctx.agentsDir, "live-e2e-blocking.md"),
		`---\nname: live-e2e-blocking\ndescription: Live Herdr app blocking smoke test agent.\nmodel: ${model}\n${liveThinkingLine(ctx.model)}auto-exit: true\nmode: interactive\nasync: false\nspawning: false\ntools: bash\n---\n\nFirst run a bash command that sleeps for 2 seconds.\nThen reply with exactly \`LIVE_BLOCKING_CHILD_OK\`.`,
		"utf8",
	);

	await withHerdrAppSpace({ script: SCRIPT_NAME, name: "live-blocking", folder: workDir, ctx }, async (space) => {
		const pi = await space.startPi(ctx, { cwd: workDir });
		const log = createDescendantLog(pi.terminal);
		submit(pi.terminal, prompt);

		const parent = await waitFor(
			() => {
				log.update();
				const found = getParentEvents();
				const result = found && getToolResults(found.events, "subagent").at(-1);

				return result && getAssistantTexts(found.events).includes("LIVE_E2E_BLOCKING_OK")
					? { ...found, result }
					: undefined;
			},
			RUN_TIMEOUT_MS,
			"the parent's LIVE_E2E_BLOCKING_OK",
		).catch((error) => {
			throw new Error(
				`${error.message}\nPrompt: ${prompt}\nParent screen:\n${readScreen(pi.terminal, { history: 60 })}`,
				{
					cause: error,
				},
			);
		});

		const details = parent.result.details ?? {};
		assertBlockingResultDetails(details);
		const panes = [...log.entries.values()].filter((seen) => isShownPane(seen.first));

		if (panes.length !== 1) {
			throw new Error(
				`Expected one child pane while the blocking child ran, saw ${JSON.stringify([...log.entries.values()].map((seen) => seen.first.labels))}`,
			);
		}

		assertParentIdleDuringBlocking(parent.events);

		if (!getAssistantTexts(parseJsonl(details.sessionFile)).some((text) => text.includes("LIVE_BLOCKING_CHILD_OK"))) {
			throw new Error("Blocking child did not produce LIVE_BLOCKING_CHILD_OK.");
		}

		await waitFor(() => log.update().length === 0, 15_000, "the blocking child's terminal to close");
		submit(pi.terminal, "/quit");
		await pi.exited(30_000);
		console.log(
			`live blocking ok: ${details.id}; parent ${parent.file}; child ${details.sessionFile}; pane ${[...log.entries.keys()][0]}`,
		);
	});
}

try {
	await main();
} finally {
	ctx.cleanup();
}
