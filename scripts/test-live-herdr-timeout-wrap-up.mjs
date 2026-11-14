#!/usr/bin/env node
/**
 * Live smoke for the enforced timeout wrap-up of an interactive child in the real Herdr app (README "herdr-core
 * children"). A TUI parent Pi in a test space of the Herdr app, with `PI_SUBAGENT_HERDR_PLACEMENT=tab`, launches a
 * blocking interactive child (`timeout: 60`, `timeout-warn-threshold: 50%`) that blocks inside a synchronous custom
 * tool. At the threshold Pi ends that child's terminal and continues the same session in a replacement report-only
 * terminal, which must report before the original 60 s deadline. Checked from the parent's tool result, the child's
 * session JSONL, the tool's run count, and the parent's child terminals: at least two (the blocked one and the
 * replacement), each shown as a pane, and none left once the result arrived.
 *
 * Needs PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking].
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { setup } from "./live-test-common.mjs";
import {
	createDescendantLog,
	isShownPane,
	readScreen,
	submit,
	waitFor,
	withHerdrAppSpace,
} from "./live-test-herdr-app.mjs";

const SCRIPT_NAME = "test-live-herdr-timeout-wrap-up";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const LIVE_MODEL_ENV = "PI_SUBAGENT_LIVE_MODEL";

const RUN_TIMEOUT_MS = 180_000;

/** How long the child terminals get to be removed after the parent has its result. */
const CHILD_CLEANUP_TIMEOUT_MS = 20_000;

function parseJsonl(file) {
	if (!existsSync(file)) return [];

	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.flatMap((line) => {
			try {
				return [JSON.parse(line)];
			} catch {
				return [];
			}
		});
}

function listJsonlFiles(dir) {
	if (!existsSync(dir)) return [];
	const files = [];

	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);

		if (entry.isDirectory()) files.push(...listJsonlFiles(path));
		else if (entry.isFile() && path.endsWith(".jsonl")) files.push(path);
	}

	return files;
}

function getText(events, role) {
	return events
		.filter((event) => event.type === "message" && event.message?.role === role)
		.flatMap((event) => event.message.content ?? [])
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

function getAssistantTexts(events) {
	return events
		.filter((event) => event.type === "message" && event.message?.role === "assistant")
		.flatMap((event) => event.message.content ?? [])
		.filter((part) => part.type === "text")
		.map((part) => part.text.trim());
}

function findParentSession(sessionDir, marker) {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);

		if (getText(events, "user").includes(marker)) return { file, events };
	}

	return null;
}

function findChildSession(sessionDir, childName) {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);

		const metadata = events.find(
			(event) => event.type === "custom" && event.customType === "pi-subagents_launch_metadata",
		)?.data;

		if (metadata?.name === childName) return { file, events, metadata };
	}

	return null;
}

function getSubagentResult(events) {
	return events
		.filter(
			(event) =>
				event.type === "message" && event.message?.role === "toolResult" && event.message.toolName === "subagent",
		)
		.map((event) => event.message)
		.at(-1);
}

function writeProbe(ctx, agentName) {
	writeFileSync(
		join(ctx.extensionsDir, "blocking-layout-tool.ts"),
		`import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Type } from "typebox";
export default function (pi) {
  pi.registerTool({
    name: "block_custom_layout",
    label: "Block Custom Layout",
    description: "Block the child event loop inside a synchronous native operation.",
    parameters: Type.Object({}),
    async execute() {
      const file = ${JSON.stringify(join(ctx.snapshotsDir, "tool-count"))};
      mkdirSync(dirname(file), { recursive: true });
      const count = existsSync(file) ? Number(readFileSync(file, "utf8")) || 0 : 0;
      writeFileSync(file, String(count + 1), "utf8");
      execFileSync(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], { stdio: "ignore" });
      return { content: [{ type: "text", text: "BLOCK_RETURNED" }], details: {} };
    },
  });
}
`,
		"utf8",
	);
	writeFileSync(
		join(ctx.agentsDir, `${agentName}.md`),
		`---
name: ${agentName}
description: Live Herdr enforced timeout wrap-up probe.
mode: interactive
auto-exit: true
async: false
spawning: false
extensions: all
tools: block_custom_layout
timeout: 60
timeout-warn-threshold: 50%
no-context-files: true
---

Immediately call \`block_custom_layout\` once. Do not write text before the call.
If a later instruction puts you in report-only mode, do not retry the tool; report the interruption and stop.
`,
		"utf8",
	);
}

/** The parent's environment beyond the root isolation of `rootPiCommand`: each child terminal in a tab of its own. */
const PARENT_ENV = { PI_SUBAGENT_HERDR_PLACEMENT: "tab" };

function buildWrapUpPrompt(childName, agentName, marker) {
	return (
		`Call subagent with name "${childName}", agent "${agentName}", title "Live timeout wrap-up", task "Follow your exact built-in instructions.". ` +
		`After it returns, reply exactly "${marker}".`
	);
}

function completedWrapUp(marker, parent, result) {
	return parent && result?.details?.status === "completed" && getAssistantTexts(parent.events).includes(marker)
		? result
		: undefined;
}

function failedWrapUp(result) {
	return result?.details?.status === "failed" || result?.details?.status === "cancelled";
}

function settledWrapUpResult(marker, parent, result) {
	const completed = completedWrapUp(marker, parent, result);

	if (completed) return completed;

	if (failedWrapUp(result)) {
		throw new Error(`Interactive child failed: ${JSON.stringify(result.details)}`);
	}

	return undefined;
}

function assertWrapUpMetadata(details) {
	if (
		details.timeoutWrapUp?.kind !== "timeout" ||
		details.timeoutWrapUp?.seconds !== 60 ||
		details.timeoutWrapUp?.threshold !== 50
	) {
		throw new Error(`Missing interactive wrap-up metadata: ${JSON.stringify(details.timeoutWrapUp)}`);
	}
}

function assertWrapUpResultFields(details) {
	if (details.mode !== "interactive" || details.deliveryState !== "awaited") {
		throw new Error(`Unexpected interactive result shape: ${JSON.stringify(details)}`);
	}

	assertWrapUpMetadata(details);
}

function assertWrapUpClock(details) {
	if (details.timedOut !== undefined || details.elapsed < 29 || details.elapsed >= 60) {
		throw new Error(`Interactive wrap-up missed its original clock: ${JSON.stringify(details)}`);
	}
}

function assertWrapUpTerminalsObserved(log) {
	const seen = [...log.entries.values()].map((entry) => entry.first);

	if (seen.length < 2 || !seen.every(isShownPane)) {
		throw new Error(
			`Expected the blocked child terminal and a replacement wrap-up terminal, each shown as a pane, observed ${JSON.stringify(seen.map((facts) => ({ address: facts.address, labels: facts.labels })))}`,
		);
	}
}

function assertWrapUpContinuation(ctx, details, childName) {
	const child = findChildSession(ctx.sessionDir, childName);

	if (!child || child.file !== details.sessionFile) {
		throw new Error("The replacement did not continue the same session.");
	}

	if (!getText(child.events, "user").includes("interrupted your previous active operation")) {
		throw new Error("The replacement pane never received the report-only prompt.");
	}

	if (!getAssistantTexts(child.events).some((text) => text.length > 0)) {
		throw new Error("The replacement pane produced no report.");
	}
}

function assertToolRanOnce(ctx) {
	const toolCount = Number(readFileSync(join(ctx.snapshotsDir, "tool-count"), "utf8"));

	if (toolCount !== 1) throw new Error(`The blocked tool executed ${toolCount} times instead of once.`);
}

async function assertChildTerminalsRemoved(log) {
	await waitFor(() => log.update().length === 0, CHILD_CLEANUP_TIMEOUT_MS, "the child terminals to be removed").catch(
		(error) => {
			throw new Error(`A child terminal remained after the report-only continuation completed: ${error.message}`, {
				cause: error,
			});
		},
	);
}

async function runLive(ctx, space, model) {
	const token = `${Date.now()}-${process.pid}`;
	const marker = `LIVE_HERDR_TIMEOUT_WRAP_UP_DONE_${token}`;
	const agentName = `live-timeout-wrap-up-${process.pid}`;
	const childName = `herdr-timeout-child-${process.pid}`;
	writeProbe(ctx, agentName);

	const pi = await space.startPi(ctx, { cwd: ctx.workDir, env: PARENT_ENV });
	const log = createDescendantLog(pi.terminal);
	submit(pi.terminal, buildWrapUpPrompt(childName, agentName, marker));

	const finalResult = await waitFor(
		() => {
			log.update();

			const parent = findParentSession(ctx.sessionDir, marker);
			const result = parent ? getSubagentResult(parent.events) : undefined;

			return settledWrapUpResult(marker, parent, result);
		},
		RUN_TIMEOUT_MS,
		"the interactive wrap-up",
	).catch((error) => {
		throw new Error(`${error.message}. Parent screen:\n${readScreen(pi.terminal, { history: 60 })}`, { cause: error });
	});

	assertWrapUpResultFields(finalResult.details);
	assertWrapUpClock(finalResult.details);
	assertWrapUpTerminalsObserved(log);
	assertWrapUpContinuation(ctx, finalResult.details, childName);
	assertToolRanOnce(ctx);
	await assertChildTerminalsRemoved(log);

	console.log(
		`live Herdr timeout wrap-up ok: ended the blocked child terminal, opened a report terminal, and completed in ${finalResult.details.elapsed}s ` +
			`inside the original 60s clock (${model}); parent session ${findParentSession(ctx.sessionDir, marker).file}, child session ${finalResult.details.sessionFile}`,
	);
}

async function main() {
	if (process.env[OPT_IN_ENV] !== "1" || !process.env[LIVE_MODEL_ENV]) {
		console.log(
			`SKIP ${SCRIPT_NAME}: set ${OPT_IN_ENV}=1 and ${LIVE_MODEL_ENV}=provider/model[:thinking]. No Herdr spaces or terminals were created.`,
		);

		return;
	}

	const ctx = setup("herdr-timeout-wrap-up");
	ctx.workDir = join(ctx.tmpRoot, "work");
	mkdirSync(ctx.workDir, { recursive: true });

	try {
		await withHerdrAppSpace(
			{ script: SCRIPT_NAME, name: `pi-subagents-herdr-timeout-${Date.now().toString(36)}`, folder: ctx.workDir, ctx },
			(space) => runLive(ctx, space, ctx.model),
		);
	} finally {
		ctx.cleanup();
	}
}

await main();
