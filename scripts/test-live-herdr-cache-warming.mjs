#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { setup, writeAgent } from "./live-test-common.mjs";
import { splitLiveTestModel } from "./live-test-config.mjs";
import { readScreen, submit, terminalStatus, waitFor, withHerdrAppSpace } from "./live-test-herdr-app.mjs";

const SCRIPT_NAME = "test-live-herdr-cache-warming";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const LIVE_MODEL_ENV = "PI_SUBAGENT_LIVE_MODEL";

const CACHE_TTL_SECONDS = 60;

const PROMPT_TOKENS = Number(process.env.PI_SUBAGENT_LIVE_CACHE_PROMPT_TOKENS ?? 200_000);

const WARMS_TIMEOUT_MS = 240_000;

const TURN_TIMEOUT_MS = 180_000;

const JOB_SECONDS = 150;

const USAGE_ENTRY = "subagent_cache_warm_usage";

const CHILD_NAME = "cache-warm-child";

const PI_WARMS_WAITS = process.env.PI_SUBAGENT_LIVE_PI_WARMS_WAITS === "1";

const SAME_CYCLE_MS = 25_000;

const PI_WARMS_WAITS_FIXTURE = [
	'import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";',
	"",
	"// Pi's own warmer reads the mode from the file-backed settings; pi-subagents reads an in-memory copy.",
	"const mode = SettingsManager.prototype.getCacheWarmingMode;",
	"SettingsManager.prototype.getCacheWarmingMode = function () {",
	"  const value = mode.call(this);",
	'  return typeof this.storage?.globalSettingsPath === "string" && value === "streaming" ? "idle" : value;',
	"};",
	"",
	"// Pi rebuilds custom messages on every projection; keep one object per entry so Pi's warmer sees the same context.",
	"const stable = new WeakMap();",
	"const project = SessionManager.prototype.buildSessionProjection;",
	"SessionManager.prototype.buildSessionProjection = function () {",
	"  const projection = project.call(this);",
	"  const swaps = new Map();",
	"  for (const entry of projection.entries) {",
	'    if (entry.sourceEntry.type !== "custom_message") continue;',
	"    const kept = stable.get(entry.sourceEntry);",
	"    if (!kept) { stable.set(entry.sourceEntry, entry.messages); continue; }",
	"    entry.messages.forEach((message, index) => kept[index] && swaps.set(message, kept[index]));",
	"    entry.messages = kept;",
	"  }",
	"  projection.messages = projection.messages.map((message) => swaps.get(message) ?? message);",
	"  return projection;",
	"};",
	"",
	"export default function () {}",
	"",
].join("\n");

function configure(ctx) {
	const settingsPath = join(ctx.configDir, "settings.json");
	const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : {};
	writeFileSync(
		settingsPath,
		JSON.stringify({ ...settings, cacheWarming: "streaming", showCacheMissNotices: true }, null, "\t"),
	);

	const { model } = splitLiveTestModel(ctx.model);
	const slash = model.indexOf("/");
	const provider = model.slice(0, slash);
	const id = model.slice(slash + 1);
	const modelsPath = join(ctx.configDir, "models.json");
	const models = existsSync(modelsPath) ? JSON.parse(readFileSync(modelsPath, "utf8")) : {};
	models.providers ??= {};
	models.providers[provider] ??= {};
	models.providers[provider].modelOverrides ??= {};
	models.providers[provider].modelOverrides[id] = {
		...models.providers[provider].modelOverrides[id],
		promptCache: { short: CACHE_TTL_SECONDS },
	};

	if (PI_WARMS_WAITS) models.providers[provider].modelOverrides[id].cost = { cacheWrite: 10, tiers: [] };
	writeFileSync(modelsPath, JSON.stringify(models, null, "\t"));

	const rows = ["# Reference ledger", "Background reference data. Never quote it unless asked."];
	let length = 0;

	for (let row = 0; length < PROMPT_TOKENS * 2; row += 1) {
		const line = `Ledger row ${row}: batch ${(row * 7919) % 100_003} archived.`;
		rows.push(line);
		length += line.length + 1;
	}

	const promptFile = join(ctx.tmpRoot, "reference-ledger.md");
	writeFileSync(promptFile, rows.join("\n"));

	if (PI_WARMS_WAITS) writeFileSync(join(ctx.tmpRoot, "pi-warms-waits.ts"), PI_WARMS_WAITS_FIXTURE);

	writeFileSync(
		join(ctx.extensionsDir, "stall-child.ts"),
		[
			"export default function (pi) {",
			'  pi.on("before_agent_start", async (_event, ctx) => {',
			`    if (process.env.PI_SUBAGENT_NAME !== ${JSON.stringify(CHILD_NAME)}) return;`,
			"    await new Promise((resolve) => {",
			"      const timer = setTimeout(resolve, 600_000);",
			'      ctx.signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); });',
			"    });",
			"  });",
			"}",
			"",
		].join("\n"),
	);
	writeAgent(
		ctx.agentsDir,
		"cache-warm-probe",
		{
			name: "cache-warm-probe",
			description: "Live cache-warming probe that stays busy.",
			mode: "background",
			async: "true",
			"auto-exit": "true",
			spawning: "false",
			timeout: "600",
			tools: "read",
			model: ctx.model,
			"no-context-files": "true",
		},
		"Reply exactly DONE.",
	);

	return promptFile;
}

function parseJsonl(file) {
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

function parentSession(ctx, marker) {
	for (const name of readdirSync(ctx.sessionDir, { recursive: true })) {
		if (!String(name).endsWith(".jsonl")) continue;
		const entries = parseJsonl(join(ctx.sessionDir, String(name)));

		if (JSON.stringify(entries).includes(marker)) return entries;
	}

	return [];
}

function assistantSaid(entry, text) {
	return (
		entry.type === "message" &&
		entry.message.role === "assistant" &&
		(entry.message.content ?? []).some((part) => part.type === "text" && part.text.includes(text))
	);
}

const shown = (entry) => entry.type === "message" || (entry.type === "custom_message" && entry.display);

function warmUsageOnAnyPi(entry) {
	if (entry.type === "usage" && entry.kind === "cache_warm") return entry.usage;

	if (entry.type === "custom" && entry.customType === USAGE_ENTRY && !entry.data.cancelled && !entry.data.failed)
		return entry.data.usage;

	return undefined;
}

function phaseWarms(entries, marker) {
	const start = entries.findLastIndex((entry) => assistantSaid(entry, marker));

	if (start < 0) return { warms: [], ended: false };

	const after = entries.slice(start + 1);
	const end = after.findIndex(shown);

	// WARNING: in streaming mode Pi's own warmer stops when the run settles, so every warm in the wait is delegated.
	const warms = (end < 0 ? after : after.slice(0, end)).filter((entry) => warmUsageOnAnyPi(entry)?.totalTokens > 0);

	return { warms, ended: end >= 0 };
}

function shownWarmLines(screen, marker) {
	const lines = screen.split("\n");
	const start = lines.findLastIndex((line) => line.includes(marker));

	return lines
		.slice(start + 1)
		.flatMap((line) => [...line.matchAll(/Cache warmed: \$(\d+\.\d+)/g)].map((match) => Number(match[1])));
}

const totalCost = (warms) => warms.reduce((sum, entry) => sum + warmUsageOnAnyPi(entry).cost.total, 0);

async function waitForTwoWarms(ctx, marker, phase) {
	await waitFor(
		() => phaseWarms(parentSession(ctx, marker), marker).warms.length >= 2,
		WARMS_TIMEOUT_MS,
		`two back-to-back delegated warms (${phase})`,
	).catch((error) => {
		throw new Error(`${error.message}. Trace log: ${join(ctx.tmpRoot, "subagent-trace.log")}`, { cause: error });
	});
}

function assertOneMergedLine(ctx, pi, marker, phase) {
	const { warms, ended } = phaseWarms(parentSession(ctx, marker), marker);

	if (!ended) throw new Error(`${phase}: the wait has not ended`);
	const total = totalCost(warms);
	const screen = readScreen(pi.terminal, { history: 120 });
	const lines = shownWarmLines(screen, marker);

	if (lines.length !== 1 || Math.abs(lines[0] - Number(total.toFixed(6))) >= 1e-6) {
		throw new Error(
			`${phase}: expected one "Cache warmed" line of $${total} for ${warms.length} back-to-back warms, ` +
				`the screen shows ${JSON.stringify(lines)}:\n${screen}`,
		);
	}

	console.log(`${phase}: ${warms.length} back-to-back warms show as one line of $${lines[0]}`);
}

function replied(entries, marker, toolName) {
	const from = toolName
		? entries.findIndex(
				(entry) =>
					entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === toolName,
			)
		: 0;

	return from >= 0 && entries.slice(from).some((entry) => assistantSaid(entry, marker));
}

async function waitForReply(ctx, pi, marker, what, from = 0) {
	await waitFor(
		() =>
			["idle", "done"].includes(terminalStatus(pi.terminal)) && replied(parentSession(ctx, marker).slice(from), marker),
		TURN_TIMEOUT_MS,
		what,
	).catch((error) => {
		throw new Error(`${error.message}. Parent screen:\n${readScreen(pi.terminal, { history: 80 })}`, { cause: error });
	});
}

const TOOL_NUDGES = 3;

async function askForTool(ctx, pi, prompt, marker, toolName) {
	submit(pi.terminal, prompt);
	await waitForReply(ctx, pi, marker, `the ${toolName} call`);

	for (let nudge = 1; !replied(parentSession(ctx, marker), marker, toolName); nudge += 1) {
		if (nudge > TOOL_NUDGES) throw new Error(`The parent never called ${toolName}.`);
		console.log(`the parent replied without calling ${toolName}; asking again`);
		const seen = parentSession(ctx, marker).length;
		submit(
			pi.terminal,
			`You replied without calling the ${toolName} tool. Call it now as asked, then reply exactly ${marker}.`,
		);
		// oxlint-disable-next-line no-await-in-loop -- each nudge waits for the turn it started.
		await waitForReply(ctx, pi, marker, `the ${toolName} call`, seen);
	}
}

function assertOneWarmerPerCycle(ctx, marker) {
	const entries = parentSession(ctx, marker);
	const start = entries.findLastIndex((entry) => assistantSaid(entry, marker));
	const after = entries.slice(start + 1);
	const end = after.findIndex(shown);

	const warms = (end < 0 ? after : after.slice(0, end))
		.filter((entry) => warmUsageOnAnyPi(entry) !== undefined)
		.map((entry) => ({ at: Date.parse(entry.timestamp), by: entry.type === "usage" ? "cache_warm" : "pi-subagents" }));

	for (let index = 1; index < warms.length; index += 1) {
		if (warms[index].at - warms[index - 1].at < SAME_CYCLE_MS)
			throw new Error(`two warms in one cycle: ${JSON.stringify(warms)}`);
	}

	if (warms.length < 2) throw new Error(`expected at least two warms in the wait, got ${JSON.stringify(warms)}`);

	const trace = readFileSync(join(ctx.tmpRoot, "subagent-trace.log"), "utf8");

	if (!trace.includes("cache-warming.native-warms-waits"))
		throw new Error(`Pi's own warmer never decided during the wait; warms: ${JSON.stringify(warms)}`);

	console.log(`Pi warms waits: one warm per cycle, ${warms.map((warm) => warm.by).join(", ")}`);
}

async function runLive(ctx, space, promptFile) {
	const token = `${Date.now().toString(36)}${process.pid}`;
	const fixture = PI_WARMS_WAITS ? ["-e", join(ctx.tmpRoot, "pi-warms-waits.ts")] : [];
	const pi = await space.startPi(ctx, { args: ["--append-system-prompt", promptFile, ...fixture] });

	const jobMarker = `JOB_STARTED_${token}`;
	await askForTool(
		ctx,
		pi,
		`First call the exec_command tool with action "start" and command "sleep ${JOB_SECONDS}". After its result, reply exactly ${jobMarker} and end your turn. ` +
			`When the job's exit message arrives later, reply exactly JOB_DONE_${token}.`,
		jobMarker,
		"exec_command",
	);

	if (PI_WARMS_WAITS) {
		await waitForReply(ctx, pi, `JOB_DONE_${token}`, "the job exit reply");
		assertOneWarmerPerCycle(ctx, jobMarker);

		return;
	}

	await waitForTwoWarms(ctx, jobMarker, "background job");
	await waitForReply(ctx, pi, `JOB_DONE_${token}`, "the job exit reply");
	assertOneMergedLine(ctx, pi, jobMarker, "background job");

	const childMarker = `CHILD_STARTED_${token}`;
	await askForTool(
		ctx,
		pi,
		`First call the subagent tool with agent "cache-warm-probe", name "${CHILD_NAME}", title "Cache warm probe", task "Reply DONE.". ` +
			`After its result, reply exactly ${childMarker} and end your turn without waiting for the child.`,
		childMarker,
		"subagent",
	);
	await waitForTwoWarms(ctx, childMarker, "async child");
	submit(pi.terminal, `Call subagent_kill with id "${CHILD_NAME}", then reply exactly CHILD_STOPPED_${token}.`);
	await waitForReply(ctx, pi, `CHILD_STOPPED_${token}`, "the child kill");
	assertOneMergedLine(ctx, pi, childMarker, "async child");
	console.log(`live cache-warming notices ok (${ctx.model})`);
}

async function main() {
	if (process.env[OPT_IN_ENV] !== "1" || !process.env[LIVE_MODEL_ENV]) {
		console.log(
			`SKIP ${SCRIPT_NAME}: set ${OPT_IN_ENV}=1 and ${LIVE_MODEL_ENV}=provider/model[:thinking]. No Herdr spaces or terminals were created.`,
		);

		return;
	}

	const ctx = setup("herdr-cache-warming");

	try {
		const promptFile = configure(ctx);
		await withHerdrAppSpace(
			{ script: SCRIPT_NAME, name: `pi-subagents-cache-warming-${Date.now().toString(36)}`, folder: ctx.tmpRoot, ctx },
			(space) => runLive(ctx, space, promptFile),
		);
	} finally {
		ctx.cleanup();
	}
}

await main();
