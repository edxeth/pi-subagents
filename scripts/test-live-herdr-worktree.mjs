#!/usr/bin/env node
/**
 * Live test: an interactive (mode: interactive) worktree child in a herdr-core
 * terminal under a TUI parent in a test space of the real Herdr app (README
 * "herdr-core children"). The prompt is submitted after startup, so the launch
 * is not forced synchronous.
 *
 * Scenarios:
 *   async-auto   async: true, auto-exit: true. The child closes itself; the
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
 *                closes the child's pane after the child replied; the handoff is in
 *                the subagent tool result.
 *
 * Each scenario checks: the child terminal appeared as a pane of the app and
 * was removed (the fallback: appeared), the parent
 * received a "## Worktree handoff" block, the child branch holds the edit, the
 * worktree folder is gone, and the parent checkout is unchanged.
 *
 * Usage: PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] npm run test:live-herdr-worktree
 * PI_SUBAGENT_LIVE_EVIDENCE_DIR copies sessions and summaries before cleanup.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { getAssistantTexts, getUserText, listJsonlFiles, parseJsonl, setup } from "./live-test-common.mjs";
import { liveThinkingLine, requireLiveTestModel, splitLiveTestModel } from "./live-test-config.mjs";
import {
	closePaneOf,
	createDescendantLog,
	isShownPane,
	pressKeys,
	readScreen,
	submit,
	waitForTerminalEnd,
	withHerdrAppSpace,
} from "./live-test-herdr-app.mjs";
import { requireLiveWindowOptIn } from "./live-test-guard.mjs";
import { pollUntil } from "./live-test-poll.mjs";
import { createRootTeardown } from "./live-test-teardown.mjs";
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

const SCENARIO_TIMEOUT_MS = 300_000;

const POLL_INTERVAL_MS = 500;

/** How long a child terminal gets to be removed after the scenario's outcome. */
const CHILD_CLEANUP_TIMEOUT_MS = 20_000;

/** How long the parent's session gets to record a submitted prompt. */
const PROMPT_TIMEOUT_MS = 60_000;

/** How long the parent Pi gets to quit after Ctrl+D. */
const PARENT_EXIT_TIMEOUT_MS = 30_000;

/**
 * The single child terminal below the parent's, from the scenario's descendant log, or "". A scenario launches one
 * child, so the first terminal that appeared below the parent is that child's.
 */
function childTerminalOf(log) {
	return [...log.entries.keys()][0] ?? "";
}

/** Whether the app showed the child terminal as a pane when it first appeared. */
function childShownAsPane(log, childTerminal) {
	return childTerminal !== "" && isShownPane(log.entries.get(childTerminal)?.first);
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

/** The parent's environment beyond the root isolation of `rootPiCommand`. */
function parentEnv(ctx) {
	return {
		// Keep worktrees under the temporary root whatever the user's own setting says.
		PI_SUBAGENT_WORKTREE_DIR: join(ctx.tmpRoot, "worktrees"),
		...GIT_ISOLATION_ENV,
	};
}

/** Start the scenario's parent Pi in a new tab of the space, in `cwd`. */
async function startParent(ctx, space, scenario, cwd = ctx.repo) {
	const { terminal } = await space.newTab(scenario.name);

	return space.startPi(ctx, { terminal, cwd, env: parentEnv(ctx) });
}

/** Quit the scenario's parent Pi with Ctrl+D on its empty editor, as a person would; returns failure texts. */
async function quitParent(pi) {
	pressKeys(pi.terminal, "ctrl+d");

	try {
		const code = await pi.exited(PARENT_EXIT_TIMEOUT_MS);

		return code === 0 ? [] : [`the parent Pi exited with ${code}`];
	} catch (error) {
		return [error.message];
	}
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

async function submitPrompt(ctx, terminal, prompt, marker) {
	submit(terminal, prompt);

	const recorded = await pollUntil(() => (findParent(ctx, marker) ? true : undefined), {
		timeoutMs: PROMPT_TIMEOUT_MS,
		intervalMs: POLL_INTERVAL_MS,
	});

	if (!recorded) {
		throw new Error(
			`the parent never recorded the submitted prompt; parent screen:\n${readScreen(terminal, { history: 60 }).slice(-2500)}`,
		);
	}
}

function childReplied(ctx, scenario) {
	const child = findChild(ctx, scenario.agentName);

	return (
		child !== null && getAssistantTexts(parseJsonl(child.file)).some((text) => text.includes(scenario.childDoneText))
	);
}

async function runScenario(ctx, space, scenario) {
	const failures = [];

	const check = (condition, message) => {
		if (!condition) failures.push(message);
	};

	writeChildAgent(ctx, scenario);
	const before = parentState(ctx.repo);
	let childTerminal = "";
	let operatorClosed = false;
	const pi = await startParent(ctx, space, scenario);
	const log = createDescendantLog(pi.terminal);

	const prompt = [
		`Call subagent with name "${scenario.childName}", agent "${scenario.agentName}", title "${scenario.title}", task "Append the line ${scenario.editLine} to the file notes.txt in your current working directory. Change nothing else.".`,
		"Do not read, edit, or write files yourself and do not use bash yourself.",
		`When the subagent's report with its "${HANDOFF_HEADER}" block has reached you, reply with exactly ${scenario.doneText} and nothing else.`,
	].join(" ");

	await submitPrompt(ctx, pi.terminal, prompt, scenario.doneText);

	const outcome = await pollUntil(
		() => {
			log.update();
			childTerminal ||= childTerminalOf(log);

			if (!scenario.autoExit && childTerminal && !operatorClosed && childReplied(ctx, scenario)) {
				closePaneOf(childTerminal);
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
		throw new Error(
			`${scenario.name}: timed out; parent screen:\n${readScreen(pi.terminal, { history: 60 }).slice(-2500)}`,
		);
	}

	const entries = handoffEntries(outcome.events);
	const handoffSource = entries[0];
	const handoff = parseHandoff(handoffSource.text);
	const child = findChild(ctx, scenario.agentName);
	const worktreePath = child?.metadata?.worktree?.worktreePath ?? null;

	check(childTerminal !== "", "no child terminal was observed");
	check(childShownAsPane(log, childTerminal), "the app did not show the child terminal as a pane");
	check(log.entries.size <= 1, `more than one child terminal appeared: ${JSON.stringify([...log.entries.keys()])}`);
	check(!scenario.autoExit ? operatorClosed : true, "the operator never closed the child pane");

	// Pi removes a child's terminal once the child ends (README "herdr-core children"): finished is not enough.
	const paneClosed =
		childTerminal !== "" &&
		(await waitForTerminalEnd(childTerminal, CHILD_CLEANUP_TIMEOUT_MS).catch(() => undefined)) === "removed";

	check(paneClosed, "the child terminal was not removed");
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
		childTerminal,
		operatorClosed,
		paneClosed,
		child: child ? childSummary(child.file) : null,
		worktreeMetadata: child?.metadata?.worktree ?? null,
		parentOwnWork: ownWork,
		git: gitEvidence(ctx.repo),
		failures: [...failures, ...(await quitParent(pi))],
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
function waitForParentDone(ctx, scenario, doneText, handoffs, parentTerminal) {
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
			throw new Error(
				`${scenario.name}: timed out; parent screen:\n${readScreen(parentTerminal, { history: 60 }).slice(-2500)}`,
			);

		return parent;
	});
}

/**
 * An async worktree child, then an async subagent_resume of it with a second
 * edit. The resume result names the child branch; the second handoff shows
 * both ranges, and its capture holds both edits.
 */
async function runResumeScenario(ctx, space, scenario) {
	const failures = [];

	const check = (condition, message) => {
		if (!condition) failures.push(message);
	};

	writeChildAgent(ctx, scenario);
	const before = parentState(ctx.repo);
	const pi = await startParent(ctx, space, scenario);

	// Markers that do not contain each other: a first-run reply must never count as the second.
	const { firstDoneText: firstDone } = scenario;

	await submitPrompt(
		ctx,
		pi.terminal,
		[
			`Call subagent with name "${scenario.childName}", agent "${scenario.agentName}", title "${scenario.title}", task "Append the line ${scenario.editLine} to the file notes.txt in your current working directory. Change nothing else.".`,
			"Do not read, edit, or write files yourself and do not use bash yourself.",
			`When the subagent's report with its "${HANDOFF_HEADER}" block has reached you, reply with exactly ${firstDone} and nothing else.`,
		].join(" "),
		firstDone,
	);
	await waitForParentDone(ctx, scenario, firstDone, 1, pi.terminal);

	const child = findChild(ctx, scenario.agentName);

	if (!child) throw new Error(`${scenario.name}: no child session after the first run`);
	const secondLine = `${scenario.editLine}-2`;

	await submitPrompt(
		ctx,
		pi.terminal,
		[
			`Call subagent_resume with sessionFile "${child.file}" and task "Append the line ${secondLine} to the file notes.txt in your current working directory. Change nothing else.".`,
			"Do not read, edit, or write files yourself and do not use bash yourself.",
			`When the resumed subagent's report with its "${HANDOFF_HEADER}" block has reached you, reply with exactly ${scenario.doneText} and nothing else.`,
		].join(" "),
		scenario.doneText,
	);

	const outcome = await waitForParentDone(ctx, scenario, scenario.doneText, 2, pi.terminal);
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
		failures: [...failures, ...(await quitParent(pi))],
	};
}

/**
 * The async fallback: the parent runs in a folder without Git, so the
 * worktree child runs there without a worktree. Its launch result starts with
 * the fallback warning, its edit lands in the folder, and no handoff arrives.
 */
async function runFallbackScenario(ctx, space, scenario) {
	const failures = [];

	const check = (condition, message) => {
		if (!condition) failures.push(message);
	};

	const folder = join(ctx.tmpRoot, "plain folder");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "notes.txt"), "notes-base\n");
	writeChildAgent(ctx, scenario);
	let childTerminal = "";
	// Earlier scenarios share the root and leave their own worktree folders there.
	const worktreesBefore = listWorktreeFolders(ctx);
	const pi = await startParent(ctx, space, scenario, folder);
	const log = createDescendantLog(pi.terminal);

	const prompt = [
		`Call subagent with name "${scenario.childName}", agent "${scenario.agentName}", title "${scenario.title}", task "Append the line ${scenario.editLine} to the file notes.txt in your current working directory. Change nothing else.".`,
		"Do not read, edit, or write files yourself and do not use bash yourself.",
		`When the subagent's report has reached you, reply with exactly ${scenario.doneText} and nothing else.`,
	].join(" ");

	await submitPrompt(ctx, pi.terminal, prompt, scenario.doneText);

	const outcome = await pollUntil(
		() => {
			log.update();
			childTerminal ||= childTerminalOf(log);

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
		throw new Error(
			`${scenario.name}: timed out; parent screen:\n${readScreen(pi.terminal, { history: 60 }).slice(-2500)}`,
		);
	}

	const launchTexts = subagentToolTexts(outcome.events);
	const warning = `Warning: sub-agent "${scenario.childName}" works directly in ${realpathSync(folder)}, not in a child worktree: it is not inside a Git repository.`;
	const notes = readFileSync(join(folder, "notes.txt"), "utf8");

	check(childTerminal !== "", "no child terminal was observed");
	check(childShownAsPane(log, childTerminal), "the app did not show the child terminal as a pane");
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
		childTerminal,
		child: findChild(ctx, scenario.agentName) ? childSummary(findChild(ctx, scenario.agentName).file) : null,
		parentOwnWork: ownWork,
		failures: [...failures, ...(await quitParent(pi))],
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

async function runScenarios(ctx, space, results) {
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
			// oxlint-disable-next-line no-await-in-loop -- scenarios share the test space and the fixture repo; one at a time
			result = await run(ctx, space, scenario);
		} catch (error) {
			result = { scenario: scenario.name, failures: [error instanceof Error ? error.message : String(error)] };
		}

		results.push(result);
	}
}

/**
 * One private root: its teardown exists from the moment setup() copied the
 * credentials. The test space (and the live window lock) is held while the
 * scenarios run; leaving it removes every terminal it opened and closes it,
 * before the teardown stops the root's leftover processes and removes the
 * root. Evidence export runs inside a try/catch/finally, so a failing export
 * is reported and never skips the teardown.
 */
async function runWithRoot() {
	const ctx = setup("wt-herdr");

	ctx.teardown = createRootTeardown({
		tmpRoot: ctx.tmpRoot,
		configDir: ctx.configDir,
		removeRoot: () => ctx.cleanup(),
	});

	const results = [];
	const teardownFailures = [];

	try {
		ctx.repo = createFixtureRepo(ctx.tmpRoot);
		ctx.trace = join(ctx.tmpRoot, "subagent-trace.log");
		ctx.marker = `pi-subagents-wt-herdr-${process.pid}`;
		await withHerdrAppSpace({ script: SCRIPT_NAME, name: ctx.marker, folder: ctx.tmpRoot }, (space) =>
			runScenarios(ctx, space, results),
		);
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

	if (await runWithRoot()) process.exit(1);
}

await main();
