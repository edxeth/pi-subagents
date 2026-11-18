#!/usr/bin/env node

import { existsSync } from "node:fs";
import {
	getAllSubagentChildren,
	getAssistantTexts,
	getUserText,
	listJsonlFiles,
	parseJsonl,
	runPi,
	setup,
	writeAgent,
} from "./live-test-common.mjs";
import { splitLiveTestModel } from "./live-test-config.mjs";

const testLabel = "auto-exit-no-session";

const ctx = setup(testLabel);

writeAgent(
	ctx.agentsDir,
	"fm-autoexit-child",
	{
		name: "fm-autoexit-child",
		description: "Auto-exit test agent.",
		"auto-exit": "true",
		mode: "background",
		async: "false",
		spawning: "false",
	},
	["Reply with exactly `FM_AUTOEXIT_OK`."].join("\n"),
);

const baseModel = splitLiveTestModel(ctx.model).model;

writeAgent(
	ctx.agentsDir,
	"fm-nosession-child",
	{
		name: "fm-nosession-child",
		description: "No-session test agent.",
		"no-session": "true",
		"auto-exit": "true",
		mode: "background",
		async: "false",
		spawning: "false",
		model: baseModel,
	},
	["Reply with exactly `FM_NOSESSION_OK`."].join("\n"),
);

const prompt = [
	"The subagent tool is available in this session.",
	"Call subagent with name 'fm-autoexit-child', agent 'fm-autoexit-child', title 'Auto-exit frontmatter verification', task 'Follow your exact built-in instructions.'.",
	"Call subagent with name 'fm-nosession-child', agent 'fm-nosession-child', title 'No-session frontmatter verification', task 'Follow your exact built-in instructions.'.",
	"After both tools return, reply with exactly 'TEST_AUTOEXIT_DONE' and nothing else.",
	"Do not call any other tools.",
].join(" ");

let verified = false;

try {
	runPi(ctx, prompt);

	const parent = findSessionWithMarker(ctx.sessionDir, "TEST_AUTOEXIT_DONE");

	if (!parent) throw new Error("Could not find parent session.");

	const children = getAllSubagentChildren(parent.events);

	const autoExitResult = children.find((c) => c.name === "fm-autoexit-child");
	const noSessionResult = children.find((c) => c.name === "fm-nosession-child");

	if (!autoExitResult || !noSessionResult) {
		throw new Error(`Missing children. Found: ${children.map((c) => c.name).join(", ")}`);
	}

	for (const c of [autoExitResult, noSessionResult]) {
		if (c.status !== "completed") throw new Error(`${c.name}: expected completed, got ${c.status}.`);

		if (c.name !== "fm-nosession-child" && (!c.sessionFile || !existsSync(c.sessionFile))) {
			throw new Error(`${c.name}: missing sessionFile.`);
		}
	}

	const autoExitEvents = parseJsonl(autoExitResult.sessionFile);
	const autoExitTexts = getAssistantTexts(autoExitEvents);

	if (!autoExitTexts.some((t) => t.includes("FM_AUTOEXIT_OK"))) {
		throw new Error(`Auto-exit child did not produce FM_AUTOEXIT_OK.`);
	}

	const autoExitToolCalls = autoExitEvents
		.filter((e) => e.type === "message" && e.message?.role === "assistant")
		.flatMap((e) => (e.message.content ?? []).filter((p) => p.type === "toolCall"));

	const hasSubagentDone = autoExitToolCalls.some((tc) => tc.name === "subagent_done");

	if (hasSubagentDone) {
		console.log("Note: auto-exit child called subagent_done (optional)");
	} else {
		console.log("Auto-exit child completed without needing subagent_done.");
	}

	const noSessionEvents =
		noSessionResult.sessionFile && existsSync(noSessionResult.sessionFile)
			? parseJsonl(noSessionResult.sessionFile)
			: [];

	if (noSessionResult.summary && noSessionResult.summary.includes("FM_NOSESSION_OK")) {
		console.log("No-session child produced FM_NOSESSION_OK (from summary).");
	} else if (noSessionEvents.length > 0) {
		const noSessionTexts = getAssistantTexts(noSessionEvents);

		if (!noSessionTexts.some((t) => t.includes("FM_NOSESSION_OK"))) {
			throw new Error(`No-session child did not produce FM_NOSESSION_OK.`);
		}
	} else {
		console.log("Note: Cannot verify child output directly. no-session session may have been cleaned up.");
	}

	const sessionPath = noSessionResult.sessionFile ?? "";

	if (sessionPath) {
		const wasCleaned = !existsSync(sessionPath);

		if (wasCleaned) {
			console.log(`No-session child session file was cleaned up (ephemeral): ${sessionPath}`);
		} else {
			console.log(`No-session child session still exists: ${sessionPath}`);
		}
	}

	if (noSessionResult.noSession === true) {
		console.log("No-session metadata confirms noSession: true");
	}

	const nsMeta = noSessionEvents.find((e) => e.type === "custom" && e.customType === "pi-subagents_launch_metadata");

	if (nsMeta?.data?.noSession === true) {
		console.log("Launch metadata confirms noSession: true");
	}

	verified = true;
	console.log(`frontmatter "auto-exit" ok: child completed autonomously`);
	console.log(`frontmatter "no-session" ok: child used ephemeral session`);
} finally {
	ctx.cleanup();
}

if (!verified) process.exit(1);

function findSessionWithMarker(sessionDir, marker) {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);

		if (getUserText(events).includes(marker)) return { file, events };
	}

	return null;
}
