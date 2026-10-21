#!/usr/bin/env node
/**
 * Live test: frontmatter `session-mode: standalone` and `session-mode: fork` params
 *
 * Verifies:
 *   - `session-mode: standalone` creates a child session with no parent lineage link
 *   - `session-mode: fork` inherits parent context into the child session
 *   - the fork child still follows its agent body, which arrives with the task
 *
 * Strategy:
 *   - Write a standalone child agent and a fork child agent
 *   - Both report their session headers and parent session info
 *   - Parent verifies standalone has no parent linkage
 *   - Parent verifies fork has parent context inherited
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	getAllSubagentChildren,
	getAssistantTexts,
	getSessionHeader,
	getUserText,
	listJsonlFiles,
	parseJsonl,
	runPi,
	setup,
	writeAgent,
} from "./live-test-common.mjs";
import { splitLiveTestModel } from "./live-test-config.mjs";

const testLabel = "session-mode";

const ctx = setup(testLabel);

const baseModel = splitLiveTestModel(ctx.model).model;

// Write standalone child agent (use bash, not extension tools, since standalone
// mode may not load all extensions the same way)
writeAgent(
	ctx.agentsDir,
	"fm-standalone-child",
	{
		name: "fm-standalone-child",
		description: "Standalone session mode test agent.",
		"session-mode": "standalone",
		"auto-exit": "true",
		mode: "background",
		async: "false",
		spawning: "false",
		tools: "bash",
	},
	[
		'First run: echo "PARENT_SESSION=$PI_SUBAGENT_PARENT_SESSION"',
		'Then run: echo "SESSION_CWD=$(pwd)"',
		"Then reply with exactly `FM_STANDALONE_OK`.",
	].join("\n"),
);

// Write fork child agent (must include model for context window resolution)
writeAgent(
	ctx.agentsDir,
	"fm-fork-child",
	{
		name: "fm-fork-child",
		description: "Fork session mode test agent.",
		"session-mode": "fork",
		"auto-exit": "true",
		mode: "background",
		async: "false",
		spawning: "false",
		tools: "bash",
		model: baseModel,
		"deny-tools": "set_tab_title",
	},
	[
		'Run bash EXACTLY ONCE: echo "PARENT_SESSION=$PI_SUBAGENT_PARENT_SESSION"',
		"Then reply ONLY with exactly `FM_FORK_OK` and nothing else.",
		"Do NOT call any other tools. Do NOT summarize. Do NOT add any extra text.",
	].join("\n"),
);

const prompt = [
	"The subagent tool is available in this session.",
	"Call subagent with name 'fm-standalone-child', agent 'fm-standalone-child', title 'Standalone session mode verification', task 'Follow your exact built-in instructions.'.",
	"Call subagent with name 'fm-fork-child', agent 'fm-fork-child', title 'Fork session mode verification', task 'Follow your exact built-in instructions.'.",
	"After both tools return, reply with exactly 'TEST_SESSION_MODE_DONE' and nothing else.",
	"Do not call any other tools.",
].join(" ");

let verified = false;

try {
	runPi(ctx, prompt);

	const parent = findSessionWithMarker(ctx.sessionDir, "TEST_SESSION_MODE_DONE");

	if (!parent) throw new Error("Could not find parent session.");

	// Use getAllSubagentChildren to handle both batch and individual formats
	const children = getAllSubagentChildren(parent.events);

	let standaloneResult, forkResult;

	for (const child of children) {
		if (child.status !== "completed") throw new Error(`${child.name}: expected completed, got ${child.status}.`);

		if (!child.sessionFile || !existsSync(child.sessionFile)) throw new Error(`${child.name}: missing sessionFile.`);

		if (child.name === "fm-standalone-child") standaloneResult = child;

		if (child.name === "fm-fork-child") forkResult = child;
	}

	if (!standaloneResult || !forkResult) throw new Error("Missing expected child results.");

	// Verify standalone child
	const standaloneEvents = parseJsonl(standaloneResult.sessionFile);
	const standaloneTexts = getAssistantTexts(standaloneEvents);

	if (!standaloneTexts.some((t) => t.includes("FM_STANDALONE_OK"))) {
		throw new Error(`Standalone child did not produce FM_STANDALONE_OK.`);
	}

	// Standalone session must NOT have parentSession in header
	const standaloneHeader = getSessionHeader(standaloneEvents);

	if (standaloneHeader?.parentSession) {
		throw new Error(`Standalone session should not have parentSession, but found: ${standaloneHeader.parentSession}`);
	}

	console.log("Standalone session header correctly lacks parentSession.");

	// Check bash output for PARENT_SESSION= value to confirm no parent linkage
	const standaloneBashTexts = standaloneEvents
		.filter((e) => e.type === "message" && e.message?.role === "toolResult" && e.message.toolName === "bash")
		.flatMap((e) => e.message.content ?? [])
		.filter((p) => p.type === "text")
		.flatMap((p) => p.text.split(/\r?\n/));

	const parentSessionLine = standaloneBashTexts.find((t) => t.startsWith("PARENT_SESSION="));

	if (parentSessionLine === undefined) {
		throw new Error("Standalone child did not report PARENT_SESSION.");
	}

	const parentVal = parentSessionLine.slice("PARENT_SESSION=".length).trim();

	if (parentVal) {
		throw new Error(`Standalone child should have empty PARENT_SESSION, got: "${parentVal}"`);
	}

	console.log("Standalone child correctly reports no parent session.");

	// Verify fork child - check directly from batch result
	const forkSessionFile = forkResult.sessionFile;
	const forkEvents = forkSessionFile && existsSync(forkSessionFile) ? parseJsonl(forkSessionFile) : [];

	const forkTexts = getAssistantTexts(forkEvents);

	// The task only says to follow built-in instructions, and FM_FORK_OK appears
	// nowhere but the agent body, so this reply proves the fork received its body.
	if (!forkTexts.some((t) => t.includes("FM_FORK_OK"))) {
		throw new Error(
			`Fork child did not produce FM_FORK_OK, so it did not follow its agent body. Replies: ${JSON.stringify(forkTexts.slice(0, 3))}`,
		);
	}

	console.log(`Fork child assistant texts: ${forkTexts.slice(0, 3).join(" | ")}`);

	// Fork session MUST have parentSession in header
	const forkHeader = getSessionHeader(forkEvents);

	if (!forkHeader?.parentSession) {
		throw new Error("Fork session header has no parentSession field. Context was not inherited.");
	}

	console.log(`Fork session correctly has parentSession: ${forkHeader.parentSession}`);

	// Check fork snapshot
	const forkSnapshot = join(ctx.snapshotsDir, "fm-fork-child.session-info.json");

	if (existsSync(forkSnapshot)) {
		const fs = JSON.parse(readFileSync(forkSnapshot, "utf8"));

		if (fs.hasParentSession) {
			console.log("Fork child correctly reports having parent session.");
		} else {
			console.log("Warning: fork child reports no parent session.");
		}
	}

	verified = true;
	console.log(`frontmatter "session-mode: standalone" ok: standalone child has no parent lineage`);
	console.log(`frontmatter "session-mode: fork" ok: fork child inherits parent context`);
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
