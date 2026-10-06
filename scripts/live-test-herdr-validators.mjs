#!/usr/bin/env node
/**
 * Importable contract validators for the live Herdr Pi smoke
 * (test-live-herdr-pi.mjs). Pure over the parent tool result and the child
 * session events, so the scenario contracts stay unit-testable without
 * Herdr, tmux, or a live model. Every error message is byte-identical to the
 * original inline checks the live gate matches on.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The script's original strict local JSONL reader: a raw readFileSync, so an
 * absent child session surfaces the original ENOENT (with code=ENOENT) instead
 * of being misclassified as missing launch metadata. Blank and malformed lines
 * are skipped exactly as before; only parsed content feeds classification.
 */
function parseStrictJsonl(file) {
	const events = [];

	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;

		try {
			events.push(JSON.parse(line));
		} catch {}
	}

	return events;
}

export function getLaunchMetadata(events) {
	for (let i = events.length - 1; i >= 0; i--) {
		const entry = events[i];

		if (entry?.type === "custom" && entry.customType === "pi-subagents_launch_metadata") {
			return entry.data;
		}
	}

	return undefined;
}

function getSessionHeader(events) {
	return events.find((entry) => entry?.type === "session");
}

function getAssistantTexts(events) {
	return events
		.filter((event) => event.type === "message" && event.message?.role === "assistant")
		.flatMap((event) => event.message.content ?? [])
		.filter((part) => part.type === "text")
		.map((part) => part.text.trim());
}

// Background children always run headless with the auto-exit override
// (src/launch/prep.ts), whatever the agent file's auto-exit says.
function expectedScenarioAutoExit(scenario) {
	return scenario.childMode === "background" ? true : scenario.autoExit;
}

function assertCompletedDeliveryMode(details, scenario) {
	if (details.status !== "completed")
		throw new Error(`Expected completed child status, got ${details.status ?? "missing"}`);

	if (details.mode !== scenario.childMode)
		throw new Error(`Expected ${scenario.childMode} child mode, got ${details.mode ?? "missing"}`);

	if (details.deliveryState !== "awaited")
		throw new Error(`Expected awaited delivery, got ${details.deliveryState ?? "missing"}`);
}

function assertAwaitedBlockingDelivery(details, scenario) {
	if (details.async !== false)
		throw new Error(`Expected blocking child async=false, got ${details.async ?? "missing"}`);

	const expectedAutoExit = expectedScenarioAutoExit(scenario);

	if (details.autoExit !== expectedAutoExit)
		throw new Error(`Expected autoExit=${expectedAutoExit}, got ${details.autoExit ?? "missing"}`);

	if (details.parentClosePolicy !== "terminate")
		throw new Error(`Expected parentClosePolicy=terminate, got ${details.parentClosePolicy ?? "missing"}`);
}

function assertDeliveryContract(details, scenario) {
	assertCompletedDeliveryMode(details, scenario);
	assertAwaitedBlockingDelivery(details, scenario);
}

function assertLaunchContract(details, scenario) {
	if (details.name !== scenario.childName)
		throw new Error(`Expected child name ${scenario.childName}, got ${details.name ?? "missing"}`);

	if (!details.sessionFile || !existsSync(details.sessionFile))
		throw new Error("Parent-visible child result missing existing sessionFile");
}

export function validateParentOutcome(scenario, toolResult) {
	const details = toolResult.details ?? {};

	assertDeliveryContract(details, scenario);
	assertLaunchContract(details, scenario);

	return details.sessionFile;
}

function assertChildExecutionMode(metadata, scenario) {
	if (metadata.mode !== scenario.childMode) throw new Error(`Child metadata mode was ${metadata.mode ?? "missing"}`);

	const expectedAutoExit = expectedScenarioAutoExit(scenario);

	if (metadata.autoExit !== expectedAutoExit)
		throw new Error(`Child metadata autoExit was ${metadata.autoExit ?? "missing"}, expected ${expectedAutoExit}`);

	if (metadata.async !== false) throw new Error(`Child metadata async was ${metadata.async ?? "missing"}`);
}

function assertChildIdentity(metadata, scenario) {
	if (metadata.parentClosePolicy !== "terminate")
		throw new Error(`Child metadata parentClosePolicy was ${metadata.parentClosePolicy ?? "missing"}`);

	if (metadata.agent !== scenario.agentName) throw new Error(`Child metadata agent was ${metadata.agent ?? "missing"}`);

	if (metadata.name !== scenario.childName) throw new Error(`Child metadata name was ${metadata.name ?? "missing"}`);
}

function assertChildWorkingDir(metadata, expectedChildCwd, scenario) {
	if (metadata.cwd !== expectedChildCwd)
		throw new Error(`Child metadata cwd ${metadata.cwd ?? "missing"} did not match ${expectedChildCwd}`);

	if (metadata.env !== `LIVE_HERDR_CHILD_ENV=${scenario.name}-env`)
		throw new Error(`Child metadata env was ${metadata.env ?? "missing"}`);
}

function assertChildToolDenials(metadata, scenario) {
	if (metadata.trustProject !== true)
		throw new Error(`Child metadata trustProject was ${metadata.trustProject ?? "missing"}`);

	if (!Array.isArray(metadata.denyTools) || !metadata.denyTools.includes("subagent")) {
		throw new Error(`Child metadata did not preserve non-spawning deny tools: ${JSON.stringify(metadata.denyTools)}`);
	}

	if (scenario.childMode === "background" && !metadata.denyTools.includes("caller_ping")) {
		throw new Error(`Background child fixture did not deny caller_ping: ${JSON.stringify(metadata.denyTools)}`);
	}
}

function assertChildDoneText(events, childSessionFile, scenario) {
	if (!getAssistantTexts(events).some((text) => text.includes(scenario.childDoneText))) {
		throw new Error(`Child session ${childSessionFile} did not include ${scenario.childDoneText}`);
	}
}

export function validateChildSession(ctx, scenario, childSessionFile) {
	const events = parseStrictJsonl(childSessionFile);
	const metadata = getLaunchMetadata(events);

	if (!metadata) throw new Error(`Child session ${childSessionFile} missing launch metadata`);

	const expectedChildCwd = join(ctx.workDir, scenario.childWorkspaceName);

	assertChildExecutionMode(metadata, scenario);
	assertChildIdentity(metadata, scenario);
	assertChildWorkingDir(metadata, expectedChildCwd, scenario);
	assertChildToolDenials(metadata, scenario);
	assertChildDoneText(events, childSessionFile, scenario);

	// Note: subagent_done is never registered for background (headless)
	// children — the auto-exit override applies — so there is no done-tool
	// assertion here; the childDoneText message above is the completion signal.
	const header = getSessionHeader(events);

	if (header?.cwd !== expectedChildCwd)
		throw new Error(`Child session cwd ${header?.cwd ?? "missing"} did not match ${expectedChildCwd}`);

	return { metadata, header };
}
