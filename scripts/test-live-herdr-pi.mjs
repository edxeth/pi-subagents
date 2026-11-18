#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import {
	getAssistantTexts,
	getToolResults,
	getUserText,
	listJsonlFiles,
	parseJsonl,
	setup,
} from "./live-test-common.mjs";
import { liveThinkingLine, splitLiveTestModel } from "./live-test-config.mjs";
import {
	closePaneOf,
	createDescendantLog,
	footerOf,
	isShownPane,
	pressKeys,
	readScreen,
	shellQuote,
	submit,
	terminalFacts,
	waitFor,
	waitForTerminalEnd,
	withHerdrAppSpace,
} from "./live-test-herdr-app.mjs";
import { getLaunchMetadata, validateChildSession, validateParentOutcome } from "./live-test-herdr-validators.mjs";
import { holdsFor } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-pi";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const LIVE_MODEL_ENV = "PI_SUBAGENT_LIVE_MODEL";

const SCENARIO_TIMEOUT_MS = 180_000;

const CHILD_CLEANUP_TIMEOUT_MS = 20_000;

const OPERATOR_WAIT_MS = 2000;

const OPERATOR_WAIT_POLL_MS = 200;

const AUTO_MIN_COLUMNS = 50;

const AUTO_MIN_ROWS = 12;

function findParentSession(sessionDir, doneText) {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);

		if (getUserText(events).includes(doneText)) return { file, events };
	}

	return undefined;
}

function findChildSession(sessionDir, scenario) {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);
		const metadata = getLaunchMetadata(events);

		if (metadata?.name === scenario.childName && metadata?.agent === scenario.agentName) return { file, events };
	}

	return undefined;
}

function writeChildAgent(ctx, scenario) {
	const { model } = splitLiveTestModel(ctx.model);
	const childCwd = join(ctx.workDir, scenario.childWorkspaceName);
	const probeCommand = `printf 'scenario=%s\\ncwd=%s\\nenv=%s\\n' ${shellQuote(scenario.name)} "$PWD" "$LIVE_HERDR_CHILD_ENV" > ${shellQuote(scenario.probePath)}; sleep 2`;

	const lifecycleInstruction = scenario.autoExit
		? `Then reply with exactly \`${scenario.childDoneText}\` and nothing else.`
		: scenario.childMode === "background"
			? `Then write a final assistant message containing exactly \`${scenario.childDoneText}\` and no other text. Then end your turn; do not message your parent.`
			: `Then reply with exactly \`${scenario.childDoneText}\` and nothing else. Stay in this pane and wait for the operator to close it; do not exit on your own.`;

	writeFileSync(
		join(ctx.agentsDir, `${scenario.agentName}.md`),
		`---
name: ${scenario.agentName}
description: Live Herdr Pi smoke child for ${scenario.name} ${scenario.childMode} auto-exit ${scenario.autoExit}.
mode: ${scenario.childMode}
auto-exit: ${scenario.autoExit ? "true" : "false"}
async: false
parent-close-policy: terminate
spawning: false
tools: bash
model: ${model}
${liveThinkingLine(ctx.model)}trust-project: true
cwd: ${childCwd}
env: |
  LIVE_HERDR_CHILD_ENV=${scenario.name}-env
---

You are the ${scenario.name} live Herdr child smoke probe.
First run this exact bash command:

\`${probeCommand}\`

${lifecycleInstruction}
`,
		"utf8",
	);
}

function buildParentPrompt(scenario) {
	return [
		`Call subagent with name "${scenario.childName}", agent "${scenario.agentName}", title "${scenario.title}", task "Follow your exact built-in instructions. Do not change the bash command.".`,
		`After the subagent tool returns, reply exactly "${scenario.doneText}".`,
	].join(" ");
}

function collectOutcome(ctx, scenario) {
	const parent = findParentSession(ctx.sessionDir, scenario.doneText);

	if (!parent) return undefined;
	const toolResult = getToolResults(parent.events, "subagent").at(-1);
	const status = toolResult?.details?.status;

	if (status === "failed" || status === "cancelled") {
		throw new Error(`Parent-visible subagent result was ${status}: ${JSON.stringify(toolResult?.details, null, 2)}`);
	}

	return getAssistantTexts(parent.events).includes(scenario.doneText) && status === "completed"
		? { parent, toolResult }
		: undefined;
}

async function operateManualChild(ctx, scenario, childTerminal) {
	const child = findChildSession(ctx.sessionDir, scenario);

	if (!child || !getAssistantTexts(child.events).some((text) => text.includes(scenario.childDoneText))) return false;

	if (terminalFacts(childTerminal)?.state !== "live") {
		throw new Error(`Manual interactive child ${scenario.childName} closed before the operator closed it`);
	}

	const stayedOpen = await holdsFor(() => terminalFacts(childTerminal)?.state === "live", {
		windowMs: OPERATOR_WAIT_MS,
		intervalMs: OPERATOR_WAIT_POLL_MS,
	});

	if (!stayedOpen) {
		throw new Error(
			`Manual interactive child ${scenario.childName} closed by itself instead of waiting for the operator`,
		);
	}

	closePaneOf(childTerminal);

	return true;
}

function childPlacement(childFacts, parentTab) {
	if (!isShownPane(childFacts)) return "hidden";

	return childFacts.labels["herdr.tab"] === parentTab ? "parent-tab" : "own-tab";
}

function expectedPlacement(scenario, parentFacts) {
	if (scenario.childMode === "background") return "hidden";

	if (scenario.parentEnv.PI_SUBAGENT_HERDR_PLACEMENT === "tab") return "own-tab";

	return Math.floor(parentFacts.cols / 2) >= AUTO_MIN_COLUMNS && parentFacts.rows >= AUTO_MIN_ROWS
		? "parent-tab"
		: "own-tab";
}

async function validateChildProbe(scenario, expectedCwd) {
	const probe = await waitFor(
		() => (existsSync(scenario.probePath) ? readFileSync(scenario.probePath, "utf8") : undefined),
		15_000,
		scenario.probePath,
	);

	if (!probe.includes(`scenario=${scenario.name}`)) throw new Error(`Probe file missing scenario marker: ${probe}`);

	if (!probe.includes(`cwd=${expectedCwd}`)) throw new Error(`Probe file missing cwd ${expectedCwd}: ${probe}`);

	if (!probe.includes(`env=${scenario.name}-env`)) throw new Error(`Probe file missing env marker: ${probe}`);
}

async function waitForOutcome(ctx, scenario, parentTerminal, log) {
	const observation = { childTerminal: undefined, operatorClosedChild: false };

	try {
		const outcome = await waitFor(
			async () => {
				log.update();
				observation.childTerminal ??= [...log.entries.keys()][0];

				if (scenario.operatorCloses && observation.childTerminal && !observation.operatorClosedChild) {
					observation.operatorClosedChild = await operateManualChild(ctx, scenario, observation.childTerminal);
				}

				return collectOutcome(ctx, scenario);
			},
			SCENARIO_TIMEOUT_MS,
			`the parent's ${scenario.doneText}`,
		);

		return { ...outcome, ...observation };
	} catch (error) {
		const parent = findParentSession(ctx.sessionDir, scenario.doneText);

		const summary = parent
			? JSON.stringify({
					file: parent.file,
					assistants: getAssistantTexts(parent.events),
					toolResults: getToolResults(parent.events, "subagent").map((result) => result.details),
				})
			: "no parent session found";

		throw new Error(
			`${scenario.name}: ${error.message}. Parent summary: ${summary}\nParent screen:\n${readScreen(parentTerminal, { history: 60 })}`,
			{ cause: error },
		);
	}
}

async function runScenario(ctx, space, scenario) {
	mkdirSync(join(ctx.workDir, scenario.childWorkspaceName), { recursive: true });
	writeChildAgent(ctx, scenario);
	const { tab, terminal } = await space.newTab(scenario.name);
	const pi = await space.startPi(ctx, { terminal, cwd: ctx.workDir, env: scenario.parentEnv });
	const parentFacts = terminalFacts(pi.terminal);
	const modelId = splitLiveTestModel(ctx.model).model.split("/").at(-1);
	await waitFor(
		() => footerOf(readScreen(pi.terminal)).includes(modelId),
		15_000,
		`${scenario.name}: the parent's footer to name the live model ${ctx.model}`,
	).catch((error) => {
		throw new Error(`${error.message}\nScreen:\n${readScreen(pi.terminal)}`, { cause: error });
	});

	const log = createDescendantLog(pi.terminal);
	submit(pi.terminal, buildParentPrompt(scenario));

	const outcome = await waitForOutcome(ctx, scenario, pi.terminal, log);

	if (log.entries.size !== 1) {
		throw new Error(
			`${scenario.name}: expected one child terminal below the parent's, saw ${JSON.stringify([...log.entries.keys()])}`,
		);
	}

	const childFacts = log.entries.get(outcome.childTerminal).first;
	const placement = childPlacement(childFacts, tab);
	const expected = expectedPlacement(scenario, parentFacts);

	if (placement !== expected) {
		throw new Error(
			`${scenario.name}: the child's terminal was ${placement}, expected ${expected} (parent ${parentFacts.cols}x${parentFacts.rows}, labels ${JSON.stringify(childFacts.labels)})`,
		);
	}

	if (scenario.operatorCloses && !outcome.operatorClosedChild) {
		throw new Error(`Manual interactive scenario ${scenario.name} did not reach the operator close`);
	}

	const childSessionFile = validateParentOutcome(scenario, outcome.toolResult);
	const { metadata } = validateChildSession(ctx, scenario, childSessionFile);
	await validateChildProbe(scenario, metadata.cwd);

	const ended = await waitForTerminalEnd(outcome.childTerminal, CHILD_CLEANUP_TIMEOUT_MS);

	if (ended !== "removed" || log.update().length > 0) {
		throw new Error(
			`${scenario.name}: the child terminal ${outcome.childTerminal} ended as ${ended} and was not removed`,
		);
	}

	pressKeys(pi.terminal, "ctrl+d");
	const exitCode = await pi.exited(30_000);

	if (exitCode !== 0) throw new Error(`${scenario.name}: the parent Pi exited with ${exitCode}`);

	return {
		scenario: scenario.name,
		mode: scenario.childMode,
		autoExit: scenario.autoExit,
		parentEnv: scenario.parentEnv,
		parentSessionFile: outcome.parent.file,
		childSessionFile,
		childTerminal: outcome.childTerminal,
		placement,
		childTerminalClosed: true,
		operatorClosedChild: outcome.operatorClosedChild,
		cwdVerified: true,
		envVerified: true,
		parentVisibleOutcome: outcome.toolResult.details.status,
	};
}

function scenarioList(ctx) {
	const runToken = process.pid.toString(36);

	const scenario = (name, childMode, autoExit, extra = {}) => ({
		name,
		childMode,
		autoExit,
		operatorCloses: false,
		parentEnv: {},
		agentName: `live-herdr-${name}`,
		childName: `herdr-${runToken}-${name}`,
		title: `Live Herdr ${name} child`,
		childWorkspaceName: `child-workspace-${name}`,
		doneText: `LIVE_HERDR_PI_${name.toUpperCase().replaceAll("-", "_")}_DONE`,
		childDoneText: `LIVE_HERDR_PI_${name.toUpperCase().replaceAll("-", "_")}_CHILD_OK`,
		probePath: join(ctx.tmpRoot, `${name}-probe.txt`),
		...extra,
	});

	return [
		scenario("default", "interactive", true),
		scenario("tab", "interactive", true, { parentEnv: { PI_SUBAGENT_HERDR_PLACEMENT: "tab" } }),
		scenario("interactive-manual", "interactive", false, { operatorCloses: true }),
		scenario("background-auto", "background", true),
		scenario("background-manual", "background", false),
	];
}

function reportSkipIfMissingOptIn() {
	const missing = [];

	if (process.env[OPT_IN_ENV] !== "1") missing.push(`${OPT_IN_ENV}=1`);

	if (!process.env[LIVE_MODEL_ENV]) missing.push(LIVE_MODEL_ENV);

	if (missing.length === 0) return false;
	console.log(
		`SKIP ${SCRIPT_NAME}: set ${missing.join(" and ")} to run the real live Pi Herdr smoke. No Herdr spaces or terminals were created.`,
	);

	return true;
}

async function main() {
	if (reportSkipIfMissingOptIn()) return;

	const ctx = setup("herdr-pi");
	ctx.workDir = join(ctx.tmpRoot, "work");
	mkdirSync(ctx.workDir, { recursive: true });
	const marker = `pi-subagents-herdr-pi-${Date.now().toString(36)}`;

	try {
		const results = await withHerdrAppSpace(
			{ script: SCRIPT_NAME, name: marker, folder: ctx.workDir, ctx },
			async (space) => {
				const done = [];

				for (const scenario of scenarioList(ctx)) {
					// oxlint-disable-next-line no-await-in-loop -- intentional sequential scenarios
					done.push(await runScenario(ctx, space, scenario));
				}

				return done;
			},
		);

		console.log(
			JSON.stringify({ status: "passed", script: SCRIPT_NAME, liveModel: ctx.model, scenarios: results }, null, 2),
		);
	} finally {
		ctx.cleanup();
	}
}

await main();
