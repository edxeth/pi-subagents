#!/usr/bin/env node
/**
 * Live test: an interactive (mode: interactive) worktree child in a Herdr pane
 * under a TUI parent. The prompt is submitted after startup, so the launch is
 * not forced synchronous.
 *
 * Scenarios:
 *   async-auto   async: true, auto-exit: true. The pane closes itself; the
 *                handoff reaches the parent as the delivered report. The
 *                launch result names the child branch.
 *   async-fallback  the same agent shape started in a folder without Git: the
 *                launch result starts with the fallback warning, the child
 *                edits that folder, and no handoff arrives.
 *   async-resume  async-auto, then an async subagent_resume of the same child
 *                with a second edit: the resume result names the child branch,
 *                the second handoff shows the all-runs and this-run ranges,
 *                and its capture holds both edits.
 *   sync-manual  async: false, auto-exit: false. The operator (this script)
 *                closes the pane after the child replied; the handoff is in
 *                the subagent tool result.
 *
 * Each scenario checks: the child pane appeared and closed, the parent
 * received a "## Worktree handoff" block, the child branch holds the edit, the
 * worktree folder is gone, and the parent checkout is unchanged.
 *
 * Usage: PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] npm run test:live-herdr-worktree
 * PI_SUBAGENT_LIVE_EVIDENCE_DIR copies sessions and summaries before cleanup.
 */

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import {
	getAssistantTexts,
	getUserText,
	listJsonlFiles,
	parseJsonl,
	rootIsolationUnsetFlags,
	setup,
} from "./live-test-common.mjs";
import { liveThinkingLine, requireLiveTestModel, splitLiveTestModel } from "./live-test-config.mjs";
import { acquireLiveWindowLock, requireLiveWindowOptIn } from "./live-test-guard.mjs";
import { pollUntil, sleep } from "./live-test-poll.mjs";
import { createRootTeardown, registerSignalCleanup } from "./live-test-teardown.mjs";
import {
	branchExists,
	childSummary,
	createFixtureRepo,
	git,
	GIT_ISOLATION_ENV,
	gitEvidence,
	HANDOFF_HEADER,
	launchMetadataOf,
	parentState,
	parseHandoff,
	sameState,
	showFile,
} from "./live-worktree-fixture.mjs";

const SCRIPT_NAME = "test-live-herdr-worktree";

const EVIDENCE_ENV = "PI_SUBAGENT_LIVE_EVIDENCE_DIR";

const HERDR_TIMEOUT_MS = 10_000;

const SCENARIO_TIMEOUT_MS = 300_000;

const POLL_INTERVAL_MS = 500;

const repoRoot = resolve(import.meta.dirname, "..");

const extensionSource = join(repoRoot, "src", "index.ts");

function shellQuote(value) {
	return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function herdr(args) {
	return execFileSync("herdr", args, { encoding: "utf8", timeout: HERDR_TIMEOUT_MS });
}

function herdrResult(args) {
	const parsed = JSON.parse(herdr(args));

	if (parsed?.error) throw new Error(`herdr ${args.join(" ")} failed: ${JSON.stringify(parsed.error)}`);

	return parsed.result;
}

function listPanes() {
	return herdrResult(["pane", "list"]).panes ?? [];
}

function listTabs() {
	return herdrResult(["tab", "list"]).tabs ?? [];
}

/** How long closed Herdr surfaces get to disappear from Herdr's lists. */
const SURFACE_CLOSE_TIMEOUT_MS = 10_000;

function openSurfaces(surfaces) {
	const panes = new Set(listPanes().map((pane) => pane.pane_id));
	const tabs = new Set(listTabs().map((tab) => tab.tab_id));

	return surfaces.filter((surface) => (surface.kind === "pane" ? panes : tabs).has(surface.id));
}

/**
 * Close the tracked Herdr panes, then tabs, that are still open, and verify
 * that Herdr no longer lists them. Returns failure texts. A surface that is
 * already gone needs nothing: an auto-exited child pane, or a tab that Herdr
 * removed with its last pane. So each one is looked up again just before it
 * is closed.
 */
async function closeHerdrSurfaces(surfaces) {
	const failures = [];
	const ordered = [...surfaces.filter((s) => s.kind === "pane"), ...surfaces.filter((s) => s.kind === "tab")];

	try {
		for (const surface of ordered) {
			if (openSurfaces([surface]).length === 0) continue;

			try {
				herdr([surface.kind, "close", surface.id]);
			} catch (error) {
				failures.push(`herdr ${surface.kind} close ${surface.id} failed: ${error.message}`);
			}
		}

		const closed = await pollUntil(() => (openSurfaces(ordered).length === 0 ? true : undefined), {
			timeoutMs: SURFACE_CLOSE_TIMEOUT_MS,
			intervalMs: POLL_INTERVAL_MS,
		});

		if (closed !== true) {
			failures.push(`Herdr still lists ${JSON.stringify(openSurfaces(ordered))} after closing them`);
		}
	} catch (error) {
		failures.push(`listing Herdr surfaces failed: ${error.message}`);
	}

	return failures;
}

function paneTitle(pane) {
	return [pane?.label, pane?.terminal_title_stripped, pane?.terminal_title].filter(Boolean).join(" ");
}

function findChildPane(agentName, parentPaneId) {
	return (
		listPanes().find((pane) => pane.pane_id !== parentPaneId && paneTitle(pane).includes(`[${agentName}]`))?.pane_id ??
		""
	);
}

function paneOpen(paneId) {
	return listPanes().some((pane) => pane.pane_id === paneId);
}

function readScreen(paneId) {
	try {
		return herdr(["pane", "read", paneId, "--source", "recent", "--lines", "100", "--format", "text"]);
	} catch (error) {
		return String(error.message);
	}
}

function writeChildAgent(ctx, scenario) {
	const { model } = splitLiveTestModel(ctx.model);

	const finish = scenario.autoExit
		? `Then reply with exactly ${scenario.childDoneText} and nothing else.`
		: `Then reply with exactly ${scenario.childDoneText} and nothing else. Stay in this pane and wait for the operator to close it; do not exit on your own.`;

	writeFileSync(
		join(ctx.agentsDir, `${scenario.agentName}.md`),
		`---
name: ${scenario.agentName}
description: Live Herdr interactive worktree child (${scenario.name}).
mode: interactive
async: ${scenario.async ? "true" : "false"}
auto-exit: ${scenario.autoExit ? "true" : "false"}
worktree: true
spawning: false
no-context-files: true
deny-tools: caller_ping
tools: read, edit, write, bash
model: ${model}
${liveThinkingLine(ctx.model)}---

You are a live-test editing child in a terminal pane. Do exactly what your task says with the read, edit, or write tools.
Work in your current working directory. Do not create, switch, commit, or push Git branches.
${finish}
`,
		"utf8",
	);
}

function parentCommand(ctx, cwd = ctx.repo) {
	const unset = [
		rootIsolationUnsetFlags(),
		[
			"PI_SUBAGENT_AGENT",
			"PI_SUBAGENT_NAME",
			"PI_SUBAGENT_AUTO_EXIT",
			"PI_DENY_TOOLS",
			"PI_ARTIFACT_PROJECT_ROOT",
			"PI_SUBAGENT_SURFACE",
			"PI_SUBAGENT_MUX",
		]
			.map((key) => `-u ${key}`)
			.join(" "),
	].join(" ");

	const assignments = [
		"PI_PACKAGE_DIR=",
		"PI_SUBAGENT_EXTENSIONS=",
		"PI_SUBAGENT_DISABLE_AMBIENT_AWARENESS=1",
		"PI_SUBAGENT_SHELL_READY_DELAY_MS=1000",
		"PI_SUBAGENT_MUX=herdr",
		`PI_CODING_AGENT_DIR=${shellQuote(ctx.configDir)}`,
		`PI_SUBAGENT_TRACE_LOG=${shellQuote(ctx.trace)}`,
		// Keep worktrees under the temporary root whatever the user's own setting says.
		`PI_SUBAGENT_WORKTREE_DIR=${shellQuote(join(ctx.tmpRoot, "worktrees"))}`,
		...Object.entries(GIT_ISOLATION_ENV).map(([key, value]) => `${key}=${shellQuote(value)}`),
	].join(" ");

	const args = [
		"pi",
		"--model",
		shellQuote(ctx.model),
		"--no-approve",
		"--no-extensions",
		"-e",
		shellQuote(extensionSource),
		"--session-dir",
		shellQuote(ctx.sessionDir),
		"--no-context-files",
	].join(" ");

	return `cd ${shellQuote(cwd)} && env ${unset} ${assignments} ${args}`;
}

function findParent(ctx, marker) {
	for (const file of listJsonlFiles(ctx.sessionDir)) {
		const events = parseJsonl(file);

		if (getUserText(events).includes(marker) && !launchMetadataOf(events)) return { file, events };
	}

	return null;
}

function findChild(ctx, agentName) {
	for (const file of listJsonlFiles(ctx.sessionDir)) {
		const metadata = launchMetadataOf(parseJsonl(file));

		if (metadata?.agent === agentName) return { file, metadata };
	}

	return null;
}

function entryText(event) {
	const content = event.message?.content ?? event.content ?? "";

	if (Array.isArray(content)) {
		return content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n");
	}

	return String(content);
}

/** The block's first fact line: present in a delivered handoff, absent from the prompt that names the header. */
const HANDOFF_BODY = `${HANDOFF_HEADER}\n\n- Child branch:`;

/**
 * The session entries that carry a handoff block: a subagent tool result (sync
 * launch) or a delivered subagent_result message (async launch).
 */
function handoffEntries(events) {
	return events
		.map((event) => ({ event, text: entryText(event) }))
		.filter((entry) => entry.text.includes(HANDOFF_BODY))
		.map(({ event, text }) => ({
			type: event.type,
			role: event.message?.role ?? null,
			customType: event.customType ?? null,
			toolName: event.message?.toolName ?? null,
			text,
		}));
}

async function waitForStartup(paneId) {
	const ok = await pollUntil(
		() => {
			const screen = readScreen(paneId);

			return screen.includes("escape interrupt") ||
				screen.includes("Model scope:") ||
				screen.includes("Press ctrl+o to show full startup help")
				? true
				: undefined;
		},
		{ timeoutMs: 30_000, intervalMs: POLL_INTERVAL_MS },
	);

	if (!ok) throw new Error(`parent Pi did not start:\n${readScreen(paneId).slice(-1500)}`);
}

async function submitPrompt(ctx, paneId, prompt, marker) {
	herdr(["pane", "send-text", paneId, prompt]);

	const typed = await pollUntil(() => (readScreen(paneId).includes(marker) ? true : undefined), {
		timeoutMs: 30_000,
		intervalMs: POLL_INTERVAL_MS,
	});

	if (!typed) throw new Error("the prompt never appeared in the parent editor");
	const deadline = Date.now() + 60_000;

	// Sequential on purpose: send Enter, then watch one settle window for the parent session.
	/* oxlint-disable no-await-in-loop -- intentional sequential retry */
	while (Date.now() < deadline) {
		herdr(["pane", "send-keys", paneId, "Enter"]);

		const settled = await pollUntil(() => (findParent(ctx, marker) ? true : undefined), {
			timeoutMs: 8_000,
			intervalMs: POLL_INTERVAL_MS,
		});

		if (settled) return;
	}
	/* oxlint-enable no-await-in-loop */

	throw new Error("the parent never recorded the submitted prompt");
}

function childReplied(ctx, scenario) {
	const child = findChild(ctx, scenario.agentName);

	return (
		child !== null && getAssistantTexts(parseJsonl(child.file)).some((text) => text.includes(scenario.childDoneText))
	);
}

async function runScenario(ctx, scenario) {
	const failures = [];

	const check = (condition, message) => {
		if (!condition) failures.push(message);
	};

	writeChildAgent(ctx, scenario);
	const before = parentState(ctx.repo);
	let parentPaneId = "";
	let childPaneId = "";
	let operatorClosed = false;

	const created = herdrResult([
		"tab",
		"create",
		"--cwd",
		ctx.repo,
		"--label",
		`${ctx.marker} ${scenario.name}`,
		"--no-focus",
	]);

	// Tracked at once: the caller closes them after the scenario, and the teardown on any exit.
	if (created.tab?.tab_id) ctx.teardown.trackSurface({ kind: "tab", id: created.tab.tab_id });
	parentPaneId = (created.root_pane ?? created.pane)?.pane_id ?? "";

	if (parentPaneId) ctx.teardown.trackSurface({ kind: "pane", id: parentPaneId });

	if (!parentPaneId) throw new Error(`herdr tab create returned no pane: ${JSON.stringify(created)}`);
	await sleep(500);
	herdr(["pane", "run", parentPaneId, parentCommand(ctx)]);
	await waitForStartup(parentPaneId);

	const prompt = [
		`Call subagent with name "${scenario.childName}", agent "${scenario.agentName}", title "${scenario.title}", task "Append the line ${scenario.editLine} to the file notes.txt in your current working directory. Change nothing else.".`,
		"Do not read, edit, or write files yourself and do not use bash yourself.",
		`When the subagent's report with its "${HANDOFF_HEADER}" block has reached you, reply with exactly ${scenario.doneText} and nothing else.`,
	].join(" ");

	await submitPrompt(ctx, parentPaneId, prompt, scenario.doneText);

	const outcome = await pollUntil(
		() => {
			if (!childPaneId) {
				childPaneId = findChildPane(scenario.agentName, parentPaneId);

				if (childPaneId) ctx.teardown.trackSurface({ kind: "pane", id: childPaneId });
			}

			if (!scenario.autoExit && childPaneId && !operatorClosed && childReplied(ctx, scenario)) {
				herdr(["pane", "close", childPaneId]);
				operatorClosed = true;
			}

			const parent = findParent(ctx, scenario.doneText);

			if (!parent) return undefined;

			const done = getAssistantTexts(parent.events).some(
				(text) => text.includes(scenario.doneText) && !text.includes("Call subagent"),
			);

			return done && handoffEntries(parent.events).length > 0 ? parent : undefined;
		},
		{ timeoutMs: SCENARIO_TIMEOUT_MS, intervalMs: POLL_INTERVAL_MS },
	);

	if (!outcome) {
		throw new Error(`${scenario.name}: timed out; parent screen:\n${readScreen(parentPaneId).slice(-2500)}`);
	}

	const entries = handoffEntries(outcome.events);
	const handoffSource = entries[0];
	const handoff = parseHandoff(handoffSource.text);
	const child = findChild(ctx, scenario.agentName);
	const worktreePath = child?.metadata?.worktree?.worktreePath ?? null;

	check(childPaneId !== "", "no child pane was observed");
	check(!scenario.autoExit ? operatorClosed : true, "the operator never closed the child pane");

	const paneClosed =
		childPaneId !== "" &&
		(await pollUntil(() => (paneOpen(childPaneId) ? undefined : true), {
			timeoutMs: 20_000,
			intervalMs: POLL_INTERVAL_MS,
		})) === true;

	check(paneClosed, "the child pane is still open");
	check(handoff !== null, "the parent session holds no parsable handoff block");
	check(handoff !== null && branchExists(ctx.repo, handoff.branch), "the child branch does not exist");
	check(
		handoff !== null && showFile(ctx.repo, handoff.capture, "notes.txt") === `notes-base\n${scenario.editLine}\n`,
		"the capture lacks the edit",
	);
	check(worktreePath !== null && !existsSync(worktreePath), `the worktree folder ${worktreePath} still exists`);
	check(sameState(parentState(ctx.repo), before), "the parent checkout changed");

	if (scenario.async) {
		check(
			subagentToolTexts(outcome.events).some((text) =>
				text.includes(`It edits its own worktree on branch ${handoff?.branch ?? "pi-subagents/"}`),
			),
			"the async launch result does not name the child branch",
		);
	}

	const ownWork = (outcome.events ?? [])
		.filter((event) => event.type === "message" && event.message?.role === "assistant")
		.flatMap((event) => event.message.content ?? [])
		.filter((part) => part.type === "toolCall" && !part.name.startsWith("subagent"));

	return {
		scenario: scenario.name,
		classification:
			ownWork.length > 0
				? "duplicate"
				: handoff && showFile(ctx.repo, handoff.capture, "notes.txt")?.includes(scenario.editLine)
					? "clean_yield"
					: "auxiliary",
		parentSessionFile: outcome.file,
		handoffDeliveredAs: {
			type: handoffSource.type,
			role: handoffSource.role,
			customType: handoffSource.customType,
			toolName: handoffSource.toolName,
		},
		handoffText: handoff?.block ?? null,
		childPaneId,
		operatorClosed,
		paneClosed,
		child: child ? childSummary(child.file) : null,
		worktreeMetadata: child?.metadata?.worktree ?? null,
		parentOwnWork: ownWork,
		git: gitEvidence(ctx.repo),
		failures,
	};
}

/** Every folder under the scenarios' shared worktree root, sorted; empty when the root does not exist. */
function listWorktreeFolders(ctx) {
	const root = join(ctx.tmpRoot, "worktrees");

	return existsSync(root) ? readdirSync(root, { recursive: true }).map(String).toSorted() : [];
}

/** The texts of the parent's results of one tool: for an async child, its launch or resume acknowledgement. */
function subagentToolTexts(events, toolName = "subagent") {
	return events
		.filter((event) => event.message?.role === "toolResult" && event.message.toolName === toolName)
		.map((event) => entryText(event));
}

/**
 * Wait until the parent holds at least `handoffs` handoff blocks and replied
 * `doneText` after the last of them, so its final turn is complete.
 */
function waitForParentDone(ctx, scenario, doneText, handoffs, parentPaneId) {
	return pollUntil(
		() => {
			const parent = findParent(ctx, doneText);

			if (!parent || handoffEntries(parent.events).length < handoffs) return undefined;
			const lastHandoff = parent.events.findLastIndex((event) => entryText(event).includes(HANDOFF_BODY));

			const done = getAssistantTexts(parent.events.slice(lastHandoff + 1)).some(
				(text) => text.includes(doneText) && !text.includes("Call subagent"),
			);

			return done ? parent : undefined;
		},
		{ timeoutMs: SCENARIO_TIMEOUT_MS, intervalMs: POLL_INTERVAL_MS },
	).then((parent) => {
		if (!parent)
			throw new Error(`${scenario.name}: timed out; parent screen:\n${readScreen(parentPaneId).slice(-2500)}`);

		return parent;
	});
}

/**
 * An async worktree child, then an async subagent_resume of it with a second
 * edit. The resume result names the child branch; the second handoff shows
 * both ranges, and its capture holds both edits.
 */
async function runResumeScenario(ctx, scenario) {
	const failures = [];

	const check = (condition, message) => {
		if (!condition) failures.push(message);
	};

	writeChildAgent(ctx, scenario);
	const before = parentState(ctx.repo);

	const created = herdrResult([
		"tab",
		"create",
		"--cwd",
		ctx.repo,
		"--label",
		`${ctx.marker} ${scenario.name}`,
		"--no-focus",
	]);

	if (created.tab?.tab_id) ctx.teardown.trackSurface({ kind: "tab", id: created.tab.tab_id });
	const parentPaneId = (created.root_pane ?? created.pane)?.pane_id ?? "";

	if (parentPaneId) ctx.teardown.trackSurface({ kind: "pane", id: parentPaneId });

	if (!parentPaneId) throw new Error(`herdr tab create returned no pane: ${JSON.stringify(created)}`);
	await sleep(500);
	herdr(["pane", "run", parentPaneId, parentCommand(ctx)]);
	await waitForStartup(parentPaneId);

	// Markers that do not contain each other: a first-run reply must never count as the second.
	const { firstDoneText: firstDone } = scenario;

	await submitPrompt(
		ctx,
		parentPaneId,
		[
			`Call subagent with name "${scenario.childName}", agent "${scenario.agentName}", title "${scenario.title}", task "Append the line ${scenario.editLine} to the file notes.txt in your current working directory. Change nothing else.".`,
			"Do not read, edit, or write files yourself and do not use bash yourself.",
			`When the subagent's report with its "${HANDOFF_HEADER}" block has reached you, reply with exactly ${firstDone} and nothing else.`,
		].join(" "),
		firstDone,
	);
	await waitForParentDone(ctx, scenario, firstDone, 1, parentPaneId);

	const child = findChild(ctx, scenario.agentName);

	if (!child) throw new Error(`${scenario.name}: no child session after the first run`);
	const secondLine = `${scenario.editLine}-2`;

	await submitPrompt(
		ctx,
		parentPaneId,
		[
			`Call subagent_resume with sessionFile "${child.file}" and task "Append the line ${secondLine} to the file notes.txt in your current working directory. Change nothing else.".`,
			"Do not read, edit, or write files yourself and do not use bash yourself.",
			`When the resumed subagent's report with its "${HANDOFF_HEADER}" block has reached you, reply with exactly ${scenario.doneText} and nothing else.`,
		].join(" "),
		scenario.doneText,
	);

	const outcome = await waitForParentDone(ctx, scenario, scenario.doneText, 2, parentPaneId);
	const entries = handoffEntries(outcome.events);
	const first = parseHandoff(entries[0].text);
	const second = parseHandoff(entries.at(-1).text);
	const resumeTexts = subagentToolTexts(outcome.events, "subagent_resume");
	const branch = child.metadata?.worktree?.branch ?? "pi-subagents/";

	check(
		resumeTexts.some((text) => text.includes(`resumed. It edits its own worktree on branch ${branch}`)),
		"the async resume result does not name the child branch",
	);
	check(
		entries.at(-1).text.includes("All runs, from the launch snapshot") &&
			entries.at(-1).text.includes("This run, from the previous capture"),
		"the second handoff lacks the all-runs and this-run ranges",
	);
	check(
		second !== null &&
			showFile(ctx.repo, second.capture, "notes.txt") === `notes-base\n${scenario.editLine}\n${secondLine}\n`,
		"the second capture lacks both edits",
	);
	check(
		first !== null &&
			second !== null &&
			second.branch === first.branch &&
			second.snapshot === first.snapshot &&
			second.previous === first.capture,
		"the second handoff does not continue the first (branch, launch snapshot, previous capture)",
	);
	check(
		first !== null &&
			second !== null &&
			second.commands.length === 2 &&
			second.commands[0].includes(` ${second.snapshot} ${second.capture} |`) &&
			second.commands[1].includes(` ${first.capture} ${second.capture} |`),
		"the second handoff's commands do not span snapshot to capture and previous capture to capture",
	);
	check(sameState(parentState(ctx.repo), before), "the parent checkout changed");

	const ownWork = (outcome.events ?? [])
		.filter((event) => event.type === "message" && event.message?.role === "assistant")
		.flatMap((event) => event.message.content ?? [])
		.filter((part) => part.type === "toolCall" && !part.name.startsWith("subagent"));

	check(ownWork.length === 0, "the parent did work itself");

	return {
		scenario: scenario.name,
		classification: ownWork.length > 0 ? "duplicate" : failures.length === 0 ? "clean_yield" : "auxiliary",
		parentSessionFile: outcome.file,
		resumeTexts,
		secondHandoff: second?.block ?? null,
		parentOwnWork: ownWork,
		failures,
	};
}

/**
 * The async fallback: the parent runs in a folder without Git, so the
 * worktree child runs there without a worktree. Its launch result starts with
 * the fallback warning, its edit lands in the folder, and no handoff arrives.
 */
async function runFallbackScenario(ctx, scenario) {
	const failures = [];

	const check = (condition, message) => {
		if (!condition) failures.push(message);
	};

	const folder = join(ctx.tmpRoot, "plain folder");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "notes.txt"), "notes-base\n");
	writeChildAgent(ctx, scenario);
	let childPaneId = "";
	// Earlier scenarios share the root and leave their own worktree folders there.
	const worktreesBefore = listWorktreeFolders(ctx);

	const created = herdrResult([
		"tab",
		"create",
		"--cwd",
		folder,
		"--label",
		`${ctx.marker} ${scenario.name}`,
		"--no-focus",
	]);

	if (created.tab?.tab_id) ctx.teardown.trackSurface({ kind: "tab", id: created.tab.tab_id });
	const parentPaneId = (created.root_pane ?? created.pane)?.pane_id ?? "";

	if (parentPaneId) ctx.teardown.trackSurface({ kind: "pane", id: parentPaneId });

	if (!parentPaneId) throw new Error(`herdr tab create returned no pane: ${JSON.stringify(created)}`);
	await sleep(500);
	herdr(["pane", "run", parentPaneId, parentCommand(ctx, folder)]);
	await waitForStartup(parentPaneId);

	const prompt = [
		`Call subagent with name "${scenario.childName}", agent "${scenario.agentName}", title "${scenario.title}", task "Append the line ${scenario.editLine} to the file notes.txt in your current working directory. Change nothing else.".`,
		"Do not read, edit, or write files yourself and do not use bash yourself.",
		`When the subagent's report has reached you, reply with exactly ${scenario.doneText} and nothing else.`,
	].join(" ");

	await submitPrompt(ctx, parentPaneId, prompt, scenario.doneText);

	const outcome = await pollUntil(
		() => {
			if (!childPaneId) {
				childPaneId = findChildPane(scenario.agentName, parentPaneId);

				if (childPaneId) ctx.teardown.trackSurface({ kind: "pane", id: childPaneId });
			}

			const parent = findParent(ctx, scenario.doneText);

			const done = parent
				? getAssistantTexts(parent.events).some(
						(text) => text.includes(scenario.doneText) && !text.includes("Call subagent"),
					)
				: false;

			return done && childReplied(ctx, scenario) ? parent : undefined;
		},
		{ timeoutMs: SCENARIO_TIMEOUT_MS, intervalMs: POLL_INTERVAL_MS },
	);

	if (!outcome) {
		throw new Error(`${scenario.name}: timed out; parent screen:\n${readScreen(parentPaneId).slice(-2500)}`);
	}

	const launchTexts = subagentToolTexts(outcome.events);
	const warning = `Warning: sub-agent "${scenario.childName}" works directly in ${realpathSync(folder)}, not in a child worktree: it is not inside a Git repository.`;
	const notes = readFileSync(join(folder, "notes.txt"), "utf8");

	check(childPaneId !== "", "no child pane was observed");
	check(
		launchTexts.some((text) => text.startsWith(warning)),
		"the launch result does not start with the fallback warning",
	);
	check(!launchTexts.some((text) => text.includes("It edits its own worktree")), "the launch result names a worktree");
	check(handoffEntries(outcome.events).length === 0, "a handoff reached the parent");
	check(notes === `notes-base\n${scenario.editLine}\n`, "the folder's notes.txt lacks the edit");
	check(!existsSync(join(folder, ".git")), "a repository was created in the folder");
	check(JSON.stringify(listWorktreeFolders(ctx)) === JSON.stringify(worktreesBefore), "a worktree folder was created");

	const ownWork = (outcome.events ?? [])
		.filter((event) => event.type === "message" && event.message?.role === "assistant")
		.flatMap((event) => event.message.content ?? [])
		.filter((part) => part.type === "toolCall" && !part.name.startsWith("subagent"));

	check(ownWork.length === 0, "the parent did work itself");

	return {
		scenario: scenario.name,
		classification: ownWork.length > 0 ? "duplicate" : notes.includes(scenario.editLine) ? "clean_yield" : "auxiliary",
		parentSessionFile: outcome.file,
		launchTexts,
		childPaneId,
		child: findChild(ctx, scenario.agentName) ? childSummary(findChild(ctx, scenario.agentName).file) : null,
		parentOwnWork: ownWork,
		failures,
	};
}

function exportEvidence(ctx, results) {
	const evidence = process.env[EVIDENCE_ENV]?.trim();

	if (!evidence) return;
	const target = join(evidence, `herdr-${ctx.model.replaceAll(/[^A-Za-z0-9.-]+/g, "_")}`);
	mkdirSync(target, { recursive: true });
	cpSync(ctx.sessionDir, join(target, "sessions"), { recursive: true });

	if (existsSync(ctx.trace)) cpSync(ctx.trace, join(target, "subagent-trace.log"));

	if (ctx.repo) {
		writeFileSync(join(target, "git-log.txt"), git(ctx.repo, ["log", "--all", "--graph", "--stat", "--no-color"]));
	}

	writeFileSync(
		join(target, "summary.json"),
		`${JSON.stringify({ model: ctx.model, tmpRoot: ctx.tmpRoot, results }, null, 2)}\n`,
	);
}

async function runScenarios(ctx, results) {
	ctx.repo = createFixtureRepo(ctx.tmpRoot);
	ctx.trace = join(ctx.tmpRoot, "subagent-trace.log");
	ctx.marker = `pi-subagents-wt-herdr-${process.pid}`;
	const token = process.pid.toString(36);

	const scenarios = [
		{
			name: "async-auto",
			async: true,
			autoExit: true,
			agentName: "wt-tui-auto",
			childName: `wt-tui-${token}-auto`,
			title: "TUI worktree auto",
			editLine: "tui-edit-auto",
			doneText: "WT_TUI_AUTO_DONE",
			childDoneText: "WT_TUI_AUTO_CHILD_OK",
		},
		{
			name: "async-fallback",
			fallback: true,
			async: true,
			autoExit: true,
			agentName: "wt-tui-fallback",
			childName: `wt-tui-${token}-fallback`,
			title: "TUI worktree fallback",
			editLine: "tui-edit-fallback",
			doneText: "WT_TUI_FALLBACK_DONE",
			childDoneText: "WT_TUI_FALLBACK_CHILD_OK",
		},
		{
			name: "async-resume",
			resume: true,
			async: true,
			autoExit: true,
			agentName: "wt-tui-resume",
			childName: `wt-tui-${token}-resume`,
			title: "TUI worktree resume",
			editLine: "tui-edit-resume",
			firstDoneText: "WT_TUI_RESUME_FIRST_OK",
			doneText: "WT_TUI_RESUME_SECOND_OK",
			childDoneText: "WT_TUI_RESUME_CHILD_OK",
		},
		{
			name: "sync-manual",
			async: false,
			autoExit: false,
			agentName: "wt-tui-manual",
			childName: `wt-tui-${token}-manual`,
			title: "TUI worktree manual",
			editLine: "tui-edit-manual",
			doneText: "WT_TUI_MANUAL_DONE",
			childDoneText: "WT_TUI_MANUAL_CHILD_OK",
		},
	];

	for (const scenario of scenarios) {
		// The fixture repo is shared: reset notes.txt so each scenario starts from the same parent state.
		writeFileSync(join(ctx.repo, "notes.txt"), "notes-base\n");
		let result;

		try {
			const run = scenario.fallback ? runFallbackScenario : scenario.resume ? runResumeScenario : runScenario;
			// oxlint-disable-next-line no-await-in-loop -- scenarios share the Herdr workspace; one at a time
			result = await run(ctx, scenario);
		} catch (error) {
			result = { scenario: scenario.name, failures: [error instanceof Error ? error.message : String(error)] };
		}

		// oxlint-disable-next-line no-await-in-loop -- each scenario's surfaces close before the next one opens its own
		result.failures.push(...(await ctx.teardown.closeTrackedSurfaces()));
		results.push(result);
	}
}

/**
 * One private root: its teardown exists from the moment setup() copied the
 * credentials. Evidence export runs inside a try/catch/finally, so a failing
 * export is reported and never skips the teardown.
 */
async function runWithRoot() {
	const ctx = setup("wt-herdr");

	ctx.teardown = createRootTeardown({
		tmpRoot: ctx.tmpRoot,
		configDir: ctx.configDir,
		removeRoot: () => ctx.cleanup(),
		closeSurfaces: closeHerdrSurfaces,
	});

	const results = [];
	const teardownFailures = [];

	try {
		await runScenarios(ctx, results);
	} catch (error) {
		results.push({ scenario: "setup", failures: [error instanceof Error ? error.message : String(error)] });
	} finally {
		try {
			exportEvidence(ctx, results);
		} catch (error) {
			teardownFailures.push(`exporting evidence failed: ${error.message}`);
		} finally {
			teardownFailures.push(...(await ctx.teardown.run()));
		}
	}

	console.log(JSON.stringify({ script: SCRIPT_NAME, model: ctx.model, results, teardownFailures }, null, 2));

	return teardownFailures.length > 0 || results.some((result) => result.failures.length > 0);
}

async function main() {
	requireLiveWindowOptIn(SCRIPT_NAME);
	// Fail before the lock or any temporary root exists when the model is missing.
	requireLiveTestModel();
	const release = acquireLiveWindowLock(SCRIPT_NAME);

	const unregisterLock = registerSignalCleanup(() => {
		release();

		return [];
	});

	let failed;

	try {
		failed = await runWithRoot();
	} finally {
		unregisterLock();
		release();
	}

	if (failed) process.exit(1);
}

await main();
