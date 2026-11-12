#!/usr/bin/env node
/**
 * Live smoke for the herdr-core backend in the real Herdr app (README "herdr-core children").
 *
 * Opens a test space in the running Herdr app window, starts this checkout's Pi (TUI) in its shell terminal the way a
 * person would, and submits prompts that launch interactive children (placement and overflow), a background child
 * (hosted terminal and status), its resume, a timeout wrap-up, a nested launch, and a continue child whose parent Pi
 * quits first, whose finished terminal the child's reaper removes. While each prompt runs it
 * records every descendant terminal from hc and the space's tabs from the app, then checks them against the README
 * contract. It closes the space and restores the window's focus at the end.
 *
 * Opt in with PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and name a model with PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking].
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAssistantTexts, listJsonlFiles, parseJsonl, rootIsolationUnsetFlags, setup } from "./live-test-common.mjs";
import { liveThinkingLine, splitLiveTestModel } from "./live-test-config.mjs";

const SCRIPT_NAME = "test-live-herdr-core-pi";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const CLI_TIMEOUT_MS = 10_000;

const STARTUP_TIMEOUT_MS = 60_000;

const PROMPT_TIMEOUT_MS = 300_000;

/** How long the continue child of scenario 6 stays busy, so its parent quits first. */
const LINGER_MS = 20_000;

const POLL_INTERVAL_MS = 500;

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const extensionSource = join(repoRoot, "src", "index.ts");

if (process.env[OPT_IN_ENV] !== "1") {
	console.log(`SKIP ${SCRIPT_NAME}: set ${OPT_IN_ENV}=1 to open a test space in the running Herdr app.`);
	process.exit(0);
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function shellQuote(value) {
	return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function run(bin, args) {
	return execFileSync(bin, args, { encoding: "utf8", timeout: CLI_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
}

function hcJson(args) {
	return JSON.parse(run("herdr-core", [...args, "--json"]));
}

function appJson(args) {
	return JSON.parse(run("herdr-app", args));
}

function tryRun(bin, args) {
	try {
		return run(bin, args);
	} catch (error) {
		return `failed: ${error instanceof Error ? error.message : String(error)}`;
	}
}

/** Every live descendant of a terminal, from hc's parent links. */
function descendants(root) {
	const terminals = hcJson(["ls"]).terminals;
	const found = [];
	const queue = [root];

	while (queue.length > 0) {
		const parent = queue.shift();

		for (const terminal of terminals) {
			if (terminal.parent === parent && !found.includes(terminal.address)) {
				found.push(terminal.address);
				queue.push(terminal.address);
			}
		}
	}

	return found;
}

function spaceTabs(space) {
	const entry = appJson(["ls"]).spaces.find((candidate) => candidate.id === space);

	return entry
		? entry.tabs.map((tab) => ({ id: tab.id, name: tab.name, terminals: tab.terminals.map((t) => t.terminal) }))
		: [];
}

/** What a run of one prompt showed: each descendant terminal as first and last seen, and the statuses it reported. */
function newObservation() {
	return {
		terminals: new Map(),
		tabs: [],
		tabNames: new Map(),
		reportedStatuses: new Map(),
	};
}

function observe(observation, parentTerminal, space) {
	for (const address of descendants(parentTerminal)) {
		let facts;

		try {
			facts = hcJson(["get", address]);
		} catch {
			continue;
		}

		const seen = observation.terminals.get(address) ?? { first: facts, statuses: [], titles: [] };
		seen.last = facts;

		// hc reports a program's status as an object: {app, state, message}.
		const state = facts.status?.state;

		if (state && seen.statuses.at(-1) !== state) seen.statuses.push(state);

		if (facts.title && !seen.titles.includes(facts.title)) seen.titles.push(facts.title);
		observation.terminals.set(address, seen);
	}

	observation.tabs = spaceTabs(space);

	for (const tab of observation.tabs) observation.tabNames.set(tab.id, tab.name);
}

function findParentSession(sessionDir, marker) {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);
		const users = events.filter((event) => event.type === "message" && event.message?.role === "user");

		if (users.some((event) => JSON.stringify(event.message.content).includes(marker))) return { file, events };
	}

	return undefined;
}

/** The result the parent received for a child, as the steer message that delivers an async child's result. */
function deliveredResult(events, name) {
	return events
		.filter((event) => event.type === "custom_message" && event.customType === "subagent_result")
		.map((event) => event.details)
		.find((details) => details?.name === name);
}

function writeChildAgent(ctx, name, frontmatter, body) {
	const { model } = splitLiveTestModel(ctx.model);

	const lines = [
		"---",
		`name: ${name}`,
		`description: herdr-core live child ${name}`,
		...Object.entries({ spawning: "false", ...frontmatter }).map(([key, value]) => `${key}: ${value}`),
		"trust-project: true",
		`model: ${model}`,
		liveThinkingLine(ctx.model).trimEnd(),
		"---",
		"",
		body,
		"",
	].filter((line) => line !== "");

	writeFileSync(join(ctx.agentsDir, `${name}.md`), lines.join("\n"), "utf8");
}

function parentCommand(ctx, piBin) {
	const unset = [
		rootIsolationUnsetFlags(),
		"-u PI_SUBAGENT_MUX -u PI_SUBAGENT_SURFACE -u PI_SUBAGENT_NAME -u PI_SUBAGENT_AGENT",
	].join(" ");

	const assignments = [
		"PI_PACKAGE_DIR=",
		"PI_SUBAGENT_EXTENSIONS=",
		"PI_SUBAGENT_DISABLE_AMBIENT_AWARENESS=1",
		`PI_SUBAGENT_PI_COMMAND=${shellQuote(piBin)}`,
		`PI_CODING_AGENT_DIR=${shellQuote(ctx.configDir)}`,
		`PI_ARTIFACT_PROJECT_ROOT=${shellQuote(join(ctx.tmpRoot, "artifacts"))}`,
		`PI_SUBAGENT_TRACE_LOG=${shellQuote(join(ctx.tmpRoot, "subagent-trace.log"))}`,
	].join(" ");

	const args = [
		shellQuote(piBin),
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

	return `cd ${shellQuote(ctx.workDir)} && env ${unset} ${assignments} ${args}`;
}

async function waitFor(probe, timeoutMs, what) {
	const deadline = Date.now() + timeoutMs;

	while (Date.now() < deadline) {
		const value = probe();

		if (value) return value;
		// oxlint-disable-next-line no-await-in-loop -- the poll interval itself.
		await sleep(POLL_INTERVAL_MS);
	}

	throw new Error(`timed out waiting for ${what}`);
}

/**
 * Follow hc's events for the parent's children while a prompt runs: every status a child reports, in order. Polling
 * misses a status that lasts less than a poll interval, such as the done a print-mode child reports just before it exits.
 */
function followChildStatuses(parentTerminal, observation) {
	const events = spawn("herdr-core", ["events", "--children-of", parentTerminal, "--json"], {
		stdio: ["ignore", "pipe", "ignore"],
	});

	let pending = "";

	events.stdout.on("data", (chunk) => {
		pending += chunk.toString();
		const lines = pending.split("\n");
		pending = lines.pop() ?? "";

		for (const line of lines) {
			if (!line.trim()) continue;
			const event = JSON.parse(line).params;
			const state = event?.type === "status" ? event.data?.status?.state : undefined;

			if (!state) continue;
			const states = observation.reportedStatuses.get(event.terminal) ?? [];

			if (states.at(-1) !== state) states.push(state);
			observation.reportedStatuses.set(event.terminal, states);
		}
	});

	return () => events.kill();
}

/** `childrenClose: false`: the prompt leaves a child running, so the run does not wait for the children to close. */
async function runPrompt(ctx, state, prompt, doneText, { childrenClose = true } = {}) {
	const observation = newObservation();
	const stopFollowing = followChildStatuses(state.parentTerminal, observation);
	run("herdr-core", ["send", state.parentTerminal, prompt]);
	await waitFor(
		() => {
			observe(observation, state.parentTerminal, state.space);
			const parent = findParentSession(ctx.sessionDir, state.marker);
			const last = parent ? (getAssistantTexts(parent.events).at(-1)?.trim() ?? "") : "";
			// The parent's turn has ended with the code: an earlier message may only announce it.
			const settled = ["idle", "done"].includes(hcJson(["get", state.parentTerminal]).status?.state);

			return parent && settled && last.startsWith(doneText) ? parent : undefined;
		},
		PROMPT_TIMEOUT_MS,
		`the parent's ${doneText}`,
	);

	// The children's terminals close after the parent has its results.
	if (childrenClose) {
		await waitFor(
			() => {
				observe(observation, state.parentTerminal, state.space);

				return descendants(state.parentTerminal).length === 0;
			},
			30_000,
			"the child terminals to close",
		).catch((error) => observation.leftovers ?? (observation.leftovers = String(error)));
	}

	stopFollowing();

	return observation;
}

function summarize(observation) {
	return [...observation.terminals.entries()].map(([address, seen]) => ({
		reported: observation.reportedStatuses.get(address) ?? [],
		address,
		name: seen.first.name,
		parent: seen.first.parent,
		labels: Object.fromEntries(
			Object.entries(seen.first.labels ?? {}).filter(([key]) => key.startsWith("herdr.s") || key === "herdr.tab"),
		),
		firstSize: `${seen.first.cols}x${seen.first.rows}`,
		statuses: seen.statuses,
		titles: seen.titles,
		argv0: seen.first.argv?.slice(0, 2).join(" "),
	}));
}

const checks = [];

function check(name, ok, detail) {
	checks.push({ name, ok: Boolean(ok), detail });
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
}

/** Whether a process with this pid exists (a signal-0 check). */
function processExists(pid) {
	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		return error.code === "EPERM";
	}
}

/** Scenario 6: a continue child whose parent Pi quits first leaves no terminal behind. */
async function checkParentQuitsFirst(ctx, state) {
	await runPrompt(
		ctx,
		state,
		`${state.marker} Launch one subagent: name linger-one, agent hc-linger, title "Linger one", task "Reply LINGER-OK". Do not wait for its result: reply exactly LINGER-STARTED right after the launch.`,
		"LINGER-STARTED",
		{ childrenClose: false },
	);

	const child = descendants(state.parentTerminal)
		.map((address) => hcJson(["get", address]))
		.find((facts) => facts.labels?.["pi-subagents.background.v1"] === "1");

	const owner = child?.labels?.["pi-subagents.owner.v1"] ?? "";
	const ownerPid = Number(owner.split("@")[0]);
	console.log(JSON.stringify({ scenario: "parent quits first", child: child?.address, owner }, null, 1));
	check(
		"the continue child's terminal names the parent Pi as its owner",
		ownerPid > 0 && processExists(ownerPid),
		owner,
	);
	run("herdr-core", ["send", state.parentTerminal, "/quit"]);
	const quit = await waitFor(() => !processExists(ownerPid), 30_000, "the parent Pi to quit").catch(() => false);
	check(
		"the parent Pi quit while its child ran, and its shell kept the parent's terminal alive",
		quit && hcJson(["get", state.parentTerminal]).state === "live" && child !== undefined,
	);

	const removed = child
		? await waitFor(
				() => tryRun("herdr-core", ["get", child.address, "--json"]).includes("not_found"),
				LINGER_MS + PROMPT_TIMEOUT_MS,
				"the reaper to remove the child's terminal",
			).catch(() => false)
		: false;

	const parentFile = findParentSession(ctx.sessionDir, state.marker)?.file;

	const childReplied = listJsonlFiles(ctx.sessionDir).some(
		(file) => file !== parentFile && getAssistantTexts(parseJsonl(file)).some((text) => text.includes("LINGER-OK")),
	);

	check("the continue child finished its task after its parent quit", childReplied);
	check("the child's finished terminal was removed, though its parent's shell still runs", removed, child?.address);
}

async function main() {
	const ctx = setup("herdr-core");
	ctx.workDir = join(ctx.tmpRoot, "work");
	mkdirSync(ctx.workDir, { recursive: true });
	const piBin = run("sh", ["-c", "command -v pi"]).trim();
	const marker = `LIVE-HC-${Date.now().toString(36)}`;
	const focusBefore = appJson(["status"]);
	const state = { marker, parentTerminal: undefined, space: undefined };

	writeChildAgent(
		ctx,
		"hc-pane",
		{ mode: "interactive", "auto-exit": "true", tools: "bash", extensions: "none" },
		"Reply with exactly the code your task names, and nothing else.",
	);
	writeChildAgent(
		ctx,
		"hc-bg",
		{ mode: "background", "auto-exit": "true", tools: "bash", extensions: "none" },
		"Reply with exactly the code your task names, and nothing else.",
	);
	// A child that stays busy until the parent's group signal ends it, once: its wrap-up run must report, not block.
	const blockCount = join(ctx.tmpRoot, "block-count.txt");
	writeFileSync(
		join(ctx.extensionsDir, "block-until-killed.ts"),
		[
			'import { execFileSync } from "node:child_process";',
			'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
			'import { Type } from "typebox";',
			"export default function (pi) {",
			"  pi.registerTool({",
			'    name: "block_until_killed",',
			'    label: "Block Until Killed",',
			'    description: "Enter a synchronous wait that only the parent runtime can interrupt.",',
			"    parameters: Type.Object({}),",
			"    async execute() {",
			`      const file = ${JSON.stringify(blockCount)};`,
			'      writeFileSync(file, String((existsSync(file) ? Number(readFileSync(file, "utf8")) : 0) + 1));',
			'      execFileSync(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], { stdio: "ignore" });',
			'      return { content: [{ type: "text", text: "BLOCK_RETURNED" }], details: {} };',
			"    },",
			"  });",
			"}",
			"",
		].join("\n"),
		"utf8",
	);
	// A child that spawns gets the rest of pi-subagents only from the root's extensions folder (scripts/AGENTS.md).
	symlinkSync(repoRoot, join(ctx.extensionsDir, "pi-subagents"));
	writeChildAgent(
		ctx,
		"hc-slow",
		{
			mode: "background",
			"auto-exit": "true",
			extensions: "all",
			tools: "block_until_killed",
			timeout: "60",
			"timeout-warn-threshold": "50%",
		},
		[
			"Immediately call block_until_killed once. Do not write any assistant text before that call.",
			"If a later instruction puts you in report-only mode, obey it and report what happened without tools.",
		].join(" "),
	);
	// Keeps the continue child busy long enough for its parent to quit first (scripts/AGENTS.md: a stalling fixture).
	writeFileSync(
		join(ctx.extensionsDir, "linger.ts"),
		[
			"export default function (pi) {",
			'  pi.on("before_agent_start", async (_event, ctx) => {',
			'    if (process.env.PI_SUBAGENT_NAME !== "linger-one") return;',
			"    await new Promise((resolve) => {",
			`      const timer = setTimeout(resolve, ${LINGER_MS});`,
			'      ctx.signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); });',
			"    });",
			"  });",
			"}",
			"",
		].join("\n"),
		"utf8",
	);
	writeChildAgent(
		ctx,
		"hc-linger",
		{
			mode: "background",
			"auto-exit": "true",
			async: "true",
			"parent-close-policy": "continue",
			tools: "bash",
			extensions: "all",
		},
		"Reply with exactly the code your task names, and nothing else.",
	);
	writeChildAgent(
		ctx,
		"hc-nest",
		{ mode: "interactive", "auto-exit": "true", spawning: "true" },
		'Launch two subagents in one subagent call with children: name grand-one, agent hc-pane, title "Grand one", task "Reply GRAND-ONE-OK"; and name grand-two, agent hc-bg, title "Grand two", task "Reply GRAND-TWO-OK". Wait for both results, then reply with exactly both results and nothing else.',
	);

	try {
		const space = appJson(["do", "space.new", "--name", marker, "--folder", ctx.workDir]);
		state.space = space.space;
		state.parentTerminal = space.terminal;
		console.log(`space ${state.space}, parent terminal ${state.parentTerminal}, model ${ctx.model}`);
		await sleep(1500);
		run("herdr-core", ["send", state.parentTerminal, parentCommand(ctx, piBin)]);
		await waitFor(
			() => hcJson(["get", state.parentTerminal]).status?.state === "idle",
			STARTUP_TIMEOUT_MS,
			"Pi to start (status idle)",
		);
		const parentFacts = hcJson(["get", state.parentTerminal]);
		console.log(`parent pane ${parentFacts.cols}x${parentFacts.rows}`);

		// 1. Three interactive children at once: placement in the parent's tab, then tabs of their own.
		const panes = await runPrompt(
			ctx,
			state,
			`${marker} Launch three subagents in one subagent call with children: names pane-one, pane-two, pane-three; agent hc-pane; titles "Pane one", "Pane two", "Pane three"; tasks "Reply PANE-ONE-OK", "Reply PANE-TWO-OK", "Reply PANE-THREE-OK". Wait for all three results, then reply exactly PANES-DONE.`,
			"PANES-DONE",
		);

		const paneTerminals = summarize(panes);
		console.log(JSON.stringify({ scenario: "interactive", terminals: paneTerminals, tabs: panes.tabs }, null, 1));
		check(
			"three interactive children, each a child terminal of the parent's",
			paneTerminals.length === 3 && paneTerminals.every((t) => t.parent === state.parentTerminal),
			paneTerminals.map((t) => t.parent),
		);
		check(
			"every interactive child has app labels in the parent's space",
			paneTerminals.every((t) => t.labels["herdr.space"] === state.space),
			paneTerminals.map((t) => t.labels),
		);
		const sharedTab = paneTerminals.filter((t) => t.labels["herdr.tab"] === space.tab).length;
		const halves = [];

		for (let cols = parentFacts.cols; Math.floor(cols / 2) >= 50 && parentFacts.rows >= 12; cols = Math.ceil(cols / 2))
			halves.push(cols);
		check(
			"auto shares the parent's tab as long as the halved pane keeps 50 columns",
			sharedTab === Math.min(3, halves.length),
			{ sharedTab, parentCols: parentFacts.cols },
		);
		const ownTabs = paneTerminals.filter((t) => t.labels["herdr.tab"]?.startsWith("pi-subagents-"));
		check(
			"the other children got tabs of their own",
			ownTabs.length === 3 - sharedTab,
			ownTabs.map((t) => t.labels["herdr.tab"]),
		);
		const ownTabNames = ownTabs.map((t) => panes.tabNames.get(t.labels["herdr.tab"]));
		check(
			"each tab of its own is named after its child's session",
			ownTabNames.every((name) => /^\[hc-pane\] Pane (one|two|three)$/.test(name ?? "")),
			ownTabNames,
		);
		check("child terminals closed after their results", !panes.leftovers, panes.leftovers);

		// 2. A background child in a hidden terminal of its own, reporting status.
		const background = await runPrompt(
			ctx,
			state,
			`${marker} Launch one subagent: name bg-one, agent hc-bg, title "Background one", task "Reply BG-ONE-OK". Wait for its result, then reply exactly BG-DONE followed by the child's reply.`,
			"BG-DONE",
		);

		const bgTerminals = summarize(background);
		console.log(JSON.stringify({ scenario: "background", terminals: bgTerminals }, null, 1));
		check(
			"the background child ran in a child terminal of the parent's",
			bgTerminals.length === 1 && bgTerminals[0].parent === state.parentTerminal,
			bgTerminals,
		);
		check(
			"the background terminal has no app labels (no pane)",
			bgTerminals.length === 1 && Object.keys(bgTerminals[0].labels).length === 0,
			bgTerminals[0]?.labels,
		);
		check(
			"the background terminal runs the child launcher",
			bgTerminals[0]?.argv0?.includes("run-child") ||
				JSON.stringify(background.terminals.get(bgTerminals[0]?.address)?.first.argv ?? []).includes("run-child.mjs"),
			bgTerminals[0]?.argv0,
		);
		check(
			"the background child reported working, then done (hc's status events)",
			JSON.stringify(
				bgTerminals[0]?.reported.filter((reported) => reported === "working" || reported === "done").slice(-2),
			) === JSON.stringify(["working", "done"]),
			bgTerminals[0]?.reported,
		);
		check(
			"the background child named its terminal after its session",
			bgTerminals[0]?.titles.some((title) => title.includes("Background one")),
			bgTerminals[0]?.titles,
		);
		const parent = findParentSession(ctx.sessionDir, marker);
		check(
			"the parent received the background child's reply",
			getAssistantTexts(parent.events).some((text) => text.includes("BG-DONE") && text.includes("BG-ONE-OK")),
		);
		check("the finished background terminal was removed", !background.leftovers, background.leftovers);

		// 3. Its resume runs in a hidden terminal again.
		const resume = await runPrompt(
			ctx,
			state,
			`${marker} Resume the subagent bg-one with subagent_resume and the task "Reply BG-RESUMED-OK". Wait for its result, then reply exactly RESUME-DONE followed by its reply.`,
			"RESUME-DONE",
		);

		const resumeTerminals = summarize(resume);
		console.log(JSON.stringify({ scenario: "resume", terminals: resumeTerminals }, null, 1));
		check(
			"the resumed background run had a hidden terminal of its own",
			resumeTerminals.length === 1 && Object.keys(resumeTerminals[0].labels).length === 0,
			resumeTerminals,
		);
		check(
			"the parent received the resumed reply",
			getAssistantTexts(findParentSession(ctx.sessionDir, marker).events).some(
				(text) => text.includes("RESUME-DONE") && text.includes("BG-RESUMED-OK"),
			),
		);

		// 4. A timeout wrap-up: the report-only run of a hosted background child gets a hidden terminal of its own.
		const slow = await runPrompt(
			ctx,
			state,
			`${marker} Launch one subagent: name slow-one, agent hc-slow, title "Slow one", task "Follow your built-in instructions.". Wait for its result, then reply exactly SLOW-DONE.`,
			"SLOW-DONE",
		);

		const slowTerminals = summarize(slow);
		console.log(JSON.stringify({ scenario: "timeout wrap-up", terminals: slowTerminals }, null, 1));
		const slowResult = deliveredResult(findParentSession(ctx.sessionDir, marker).events, "slow-one");
		console.log(
			JSON.stringify({ slowResult: { ...slowResult, summary: String(slowResult?.summary ?? "").slice(0, 300) } }),
		);
		check(
			"the interrupted run and its wrap-up each ran in a hidden terminal of the parent's",
			slowTerminals.length === 2 &&
				slowTerminals.every((t) => t.parent === state.parentTerminal && Object.keys(t.labels).length === 0),
			slowTerminals.map((t) => [t.address, t.parent, t.labels]),
		);
		check(
			"the child reported through its wrap-up inside its original clock",
			slowResult?.status === "completed" &&
				slowResult?.timeoutWrapUp?.kind === "timeout" &&
				slowResult?.timedOut === undefined,
			{
				status: slowResult?.status,
				wrapUp: slowResult?.timeoutWrapUp,
				timedOut: slowResult?.timedOut,
				elapsed: slowResult?.elapsed,
			},
		);
		check(
			"the blocking tool ran once (the wrap-up run did not retry it)",
			existsSync(blockCount) && readFileSync(blockCount, "utf8") === "1",
			existsSync(blockCount) ? readFileSync(blockCount, "utf8") : "never",
		);

		// 5. Nesting: an interactive child's own children are child terminals of its terminal; an interactive one opens in
		// the root's space (its nearest shown ancestor is the child), a background one stays hidden.
		const nest = await runPrompt(
			ctx,
			state,
			`${marker} Launch one subagent: name nest-one, agent hc-nest, title "Nest one", task "Follow your built-in instructions.". Wait for its result, then reply exactly NEST-DONE followed by its result.`,
			"NEST-DONE",
		);

		const nestTerminals = summarize(nest);
		console.log(JSON.stringify({ scenario: "nested", terminals: nestTerminals }, null, 1));
		const nestChild = nestTerminals.find((t) => t.parent === state.parentTerminal);
		const grandchildren = nestTerminals.filter((t) => nestChild && t.parent === nestChild.address);
		const grandPane = grandchildren.find((t) => t.name?.includes("grand-one"));
		const grandHidden = grandchildren.find((t) => t.name?.includes("grand-two"));
		check(
			"the interactive child has a pane in the root's space",
			nestChild?.labels["herdr.space"] === state.space,
			nestChild,
		);
		check(
			"its interactive child is a child terminal of it, shown in the root's space",
			grandPane !== undefined && grandPane.labels["herdr.space"] === state.space,
			grandPane,
		);
		check(
			"its background child is a hidden child terminal of it",
			grandHidden !== undefined && Object.keys(grandHidden.labels).length === 0,
			grandHidden,
		);
		const nestReply = getAssistantTexts(findParentSession(ctx.sessionDir, marker).events).at(-1) ?? "";
		check(
			"both grandchildren's replies reached the root parent",
			nestReply.includes("GRAND-ONE-OK") && nestReply.includes("GRAND-TWO-OK"),
			nestReply.slice(0, 200),
		);

		// 6. The parent Pi quits back to its shell while a continue child runs: the shell keeps the parent's terminal
		// alive, so only the owner label tells that nobody will read the child's output. The child's reaper removes its
		// finished terminal. Last, because the parent Pi is gone afterwards.
		await checkParentQuitsFirst(ctx, state);
	} finally {
		if (state.parentTerminal) {
			for (const address of [...descendants(state.parentTerminal), state.parentTerminal]) {
				tryRun("herdr-core", ["kill", address]);
				tryRun("herdr-core", ["rm", address]);
			}
		}

		if (state.space && appJson(["ls"]).spaces.some((candidate) => candidate.id === state.space)) {
			tryRun("herdr-app", ["do", "space.close", "--id", state.space, "--confirmed", "true"]);
		}

		tryRun("herdr-app", ["do", "space.select", "--id", focusBefore.space]);
		tryRun("herdr-app", ["do", "tab.select", "--id", focusBefore.tab]);
		tryRun("herdr-app", ["do", "pane.focus", "--pane", focusBefore.focused_pane]);
		const trace = join(ctx.tmpRoot, "subagent-trace.log");
		console.log(
			`trace: ${tryRun("sh", ["-c", `grep -c . ${shellQuote(trace)} || true`]).trim()} lines; host fallbacks: ${tryRun("sh", ["-c", `grep -c host-fallback ${shellQuote(trace)} || true`]).trim()}`,
		);
		ctx.cleanup();
	}

	const failed = checks.filter((entry) => !entry.ok);
	console.log(`${SCRIPT_NAME}: ${checks.length - failed.length}/${checks.length} checks passed`);
	process.exitCode = failed.length > 0 ? 1 : 0;
}

await main();
