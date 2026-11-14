#!/usr/bin/env node
/**
 * Live test: frontmatter `mode: interactive` under a `pi -p` parent.
 *
 * A `pi -p` parent has no UI, so it launches a `mode: interactive` agent as a background child
 * (`shouldUseBackgroundLaunch` in src/launch/policy.ts). The parent runs in the shell terminal of a test space in the
 * real Herdr app, so herdr-core is its backend and the app shows its terminal: an interactive launch would open a
 * pane there. Asserted: the child completed, it ran in a hidden terminal below the parent's (no terminal below the
 * parent's ever carried app placement labels), and that terminal is gone after the parent exits.
 *
 * Opt in with PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and name a model with PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking].
 */

import { mkdirSync, writeFileSync } from "node:fs";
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
import { createDescendantLog, isShownPane, readScreen, waitFor, withHerdrAppSpace } from "./live-test-herdr-app.mjs";

const SCRIPT_NAME = "test-frontmatter-mode-interactive";

const RUN_TIMEOUT_MS = 120_000;

requireLiveWindowOptIn(SCRIPT_NAME);

const ctx = setup("interactive");

const prompt = [
	"The subagent tool is available in this session.",
	"Use exactly this sequence.",
	'Call subagent with name "fm-interactive-child", agent "fm-interactive-child", title "Interactive mode verification", task "Follow your exact built-in instructions.".',
	'After the tool returns, reply with exactly "TEST_INTERACTIVE_DONE" and nothing else.',
	"Do not call any other tools.",
].join(" ");

function findParent() {
	for (const file of listJsonlFiles(ctx.sessionDir)) {
		const events = parseJsonl(file);

		if (getUserText(events).includes("TEST_INTERACTIVE_DONE")) return { file, events };
	}

	return undefined;
}

async function main() {
	const workDir = join(ctx.tmpRoot, "work");
	mkdirSync(workDir, { recursive: true });
	writeFileSync(
		join(ctx.agentsDir, "fm-interactive-child.md"),
		`---\nname: fm-interactive-child\ndescription: Interactive mode test agent.\nmodel: ${splitLiveTestModel(ctx.model).model}\n${liveThinkingLine(ctx.model)}auto-exit: true\nmode: interactive\nspawning: false\n---\n\nReply with exactly \`FM_INTERACTIVE_OK\`.`,
		"utf8",
	);

	await withHerdrAppSpace({ script: SCRIPT_NAME, name: "fm-interactive", folder: workDir, ctx }, async (space) => {
		const pi = await space.startPi(ctx, { cwd: workDir, print: prompt });
		const log = createDescendantLog(pi.terminal);
		let settled = false;
		const exited = pi.exited(RUN_TIMEOUT_MS);
		exited.then(
			() => (settled = true),
			() => (settled = true),
		);
		// Record the terminals below the parent's while it runs: the child's hidden terminal is removed when it ends.
		await waitFor(
			() => {
				log.update();

				return settled;
			},
			RUN_TIMEOUT_MS + 5000,
			"the pi -p parent to exit",
		);

		const exitCode = await exited.catch((error) => {
			throw new Error(`${error.message}\nParent screen:\n${readScreen(pi.terminal, { history: 60 })}`, {
				cause: error,
			});
		});

		if (exitCode !== 0) throw new Error(`The pi -p parent exited with ${exitCode}.`);

		const parent = findParent();

		if (!parent || !getAssistantTexts(parent.events).includes("TEST_INTERACTIVE_DONE")) {
			throw new Error("Parent did not complete with TEST_INTERACTIVE_DONE.");
		}

		const seen = [...log.entries.entries()].map(([address, entry]) => ({
			address,
			name: entry.first.name,
			labels: entry.first.labels,
		}));

		if (seen.length === 0) {
			throw new Error("No terminal ran below the parent's: the child did not run in a hosted background terminal.");
		}

		if ([...log.entries.values()].some((entry) => isShownPane(entry.first))) {
			throw new Error(
				`Interactive child must not open a pane under a pi -p parent (it degrades to background): ${JSON.stringify(seen)}`,
			);
		}

		// A pi -p parent launches async: the tool result says "started", and the durable turn delivers the result later.
		const launch = getToolResults(parent.events, "subagent").at(-1)?.details ?? {};

		const details =
			parent.events.find((event) => event.type === "custom_message" && event.customType === "subagent_result")
				?.details ?? {};

		const childEvents = details.sessionFile ? parseJsonl(details.sessionFile) : [];

		const metadata = childEvents.find(
			(event) => event.type === "custom" && event.customType === "pi-subagents_launch_metadata",
		);

		const facts = {
			launchMode: launch.mode,
			resultStatus: details.status,
			resultMode: details.mode,
			metadataMode: metadata?.data?.mode,
			sessionFile: details.sessionFile,
		};

		if (
			details.status !== "completed" ||
			!getAssistantTexts(childEvents).some((text) => text.includes("FM_INTERACTIVE_OK"))
		) {
			throw new Error(`The interactive child did not complete with FM_INTERACTIVE_OK: ${JSON.stringify(facts)}`);
		}

		if ([launch.mode, details.mode, metadata?.data?.mode].some((mode) => mode !== "background")) {
			throw new Error(`The interactive child did not run as a background child: ${JSON.stringify(facts)}`);
		}

		await waitFor(() => log.update().length === 0, 15_000, "the child's hidden terminal to be removed");

		console.log(`child terminals: ${JSON.stringify(seen)}`);
		console.log(`parent session: ${parent.file}`);
		console.log(
			`child session: ${details.sessionFile}; result mode ${details.mode}; launch metadata mode ${metadata?.data?.mode}`,
		);
		console.log(
			`frontmatter "mode: interactive" ok: the interactive agent ran as a hidden background child of a pi -p parent`,
		);
	});
}

try {
	await main();
} finally {
	ctx.cleanup();
}
