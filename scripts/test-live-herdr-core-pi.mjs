#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAssistantTexts, listJsonlFiles, parseJsonl, setup } from "./live-test-common.mjs";
import { liveThinkingLine, splitLiveTestModel } from "./live-test-config.mjs";
import {
	createDescendantLog,
	descendantTerminals,
	followChildStatuses,
	submit,
	terminalFacts,
	terminalStatus,
	waitFor,
	withHerdrAppSpace,
} from "./live-test-herdr-app.mjs";

const SCRIPT_NAME = "test-live-herdr-core-pi";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const PROMPT_TIMEOUT_MS = 300_000;

const LINGER_MS = 20_000;

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

if (process.env[OPT_IN_ENV] !== "1") {
	console.log(`SKIP ${SCRIPT_NAME}: set ${OPT_IN_ENV}=1 to open a test space in the running Herdr app.`);
	process.exit(0);
}

function findParentSession(sessionDir, marker) {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);
		const users = events.filter((event) => event.type === "message" && event.message?.role === "user");

		if (users.some((event) => JSON.stringify(event.message.content).includes(marker))) return { file, events };
	}

	return undefined;
}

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

async function runPrompt(ctx, state, prompt, doneText, { childrenClose = true } = {}) {
	const log = createDescendantLog(state.parentTerminal);
	const follower = followChildStatuses(state.parentTerminal);
	const observation = { terminals: log.entries, reportedStatuses: follower.statuses, tabs: [], tabNames: new Map() };

	const observe = () => {
		const current = log.update();
		observation.tabs = state.app.tabs();

		for (const tab of observation.tabs) observation.tabNames.set(tab.id, tab.name);

		return current;
	};

	submit(state.parentTerminal, prompt);

	try {
		await waitFor(
			() => {
				observe();
				const parent = findParentSession(ctx.sessionDir, state.marker);
				const last = parent ? (getAssistantTexts(parent.events).at(-1)?.trim() ?? "") : "";
				const settled = ["idle", "done"].includes(terminalStatus(state.parentTerminal));

				return parent && settled && last.startsWith(doneText) ? parent : undefined;
			},
			PROMPT_TIMEOUT_MS,
			`the parent's ${doneText}`,
		);

		if (childrenClose) {
			await waitFor(() => observe().length === 0, 30_000, "the child terminals to close").catch((error) => {
				observation.leftovers = String(error);
			});
		}
	} finally {
		follower.stop();
	}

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
		child: seen.first.labels?.["pi-subagents.child.v1"] === "1",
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

function processExists(pid) {
	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		return error.code === "EPERM";
	}
}

async function checkParentQuitsFirst(ctx, state) {
	await runPrompt(
		ctx,
		state,
		`${state.marker} Launch one subagent: name linger-one, agent hc-linger, title "Linger one", task "Reply LINGER-OK". Do not wait for its result: reply exactly LINGER-STARTED right after the launch.`,
		"LINGER-STARTED",
		{ childrenClose: false },
	);

	const child = descendantTerminals(state.parentTerminal)
		.map((address) => terminalFacts(address))
		.find((facts) => facts?.labels?.["pi-subagents.background.v1"] === "1");

	const owner = child?.labels?.["pi-subagents.owner.v1"] ?? "";
	const ownerPid = Number(owner.split("@")[0]);
	console.log(JSON.stringify({ scenario: "parent quits first", child: child?.address, owner }, null, 1));
	check(
		"the continue child's terminal names the parent Pi as its owner",
		ownerPid > 0 && processExists(ownerPid),
		owner,
	);
	submit(state.parentTerminal, "/quit");
	const quit = await waitFor(() => !processExists(ownerPid), 30_000, "the parent Pi to quit").catch(() => false);
	check(
		"the parent Pi quit while its child ran, and its shell kept the parent's terminal alive",
		quit && terminalFacts(state.parentTerminal)?.state === "live" && child !== undefined,
	);

	const removed = child
		? await waitFor(
				() => terminalFacts(child.address) === undefined,
				LINGER_MS + PROMPT_TIMEOUT_MS,
				"the reaper to remove the child's terminal",
			).catch((error) => {
				console.log(`the reaper check stopped: ${error.message}`);

				return false;
			})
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
	const marker = `LIVE-HC-${Date.now().toString(36)}`;
	const state = { marker, parentTerminal: undefined, space: undefined, app: undefined };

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
		await withHerdrAppSpace({ script: SCRIPT_NAME, name: marker, folder: ctx.workDir, ctx }, async (space) => {
			state.app = space;
			state.space = space.id;
			const pi = await space.startPi(ctx, { cwd: ctx.workDir });
			state.parentTerminal = pi.terminal;
			console.log(`space ${state.space}, parent terminal ${state.parentTerminal}, model ${ctx.model}`);
			const parentFacts = terminalFacts(state.parentTerminal);
			console.log(`parent pane ${parentFacts.cols}x${parentFacts.rows}`);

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
				"every interactive child carries the child label",
				paneTerminals.every((t) => t.child),
				paneTerminals.map((t) => t.child),
			);
			check(
				"every interactive child has app labels in the parent's space",
				paneTerminals.every((t) => t.labels["herdr.space"] === state.space),
				paneTerminals.map((t) => t.labels),
			);
			const sharedTab = paneTerminals.filter((t) => t.labels["herdr.tab"] === space.tab).length;
			const halves = [];

			for (
				let cols = parentFacts.cols;
				Math.floor(cols / 2) >= 50 && parentFacts.rows >= 12;
				cols = Math.ceil(cols / 2)
			)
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
			check("the background terminal carries the child label", bgTerminals[0]?.child ?? false, bgTerminals[0]);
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

			await checkParentQuitsFirst(ctx, state);
		});
	} finally {
		const trace = join(ctx.tmpRoot, "subagent-trace.log");
		const traceLines = existsSync(trace) ? readFileSync(trace, "utf8").split("\n").filter(Boolean) : [];
		console.log(
			`trace: ${traceLines.length} lines; host fallbacks: ${traceLines.filter((line) => line.includes("host-fallback")).length}`,
		);
		ctx.cleanup();
	}

	const failed = checks.filter((entry) => !entry.ok);
	console.log(`${SCRIPT_NAME}: ${checks.length - failed.length}/${checks.length} checks passed`);
	process.exitCode = failed.length > 0 ? 1 : 0;
}

await main();
