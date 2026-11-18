#!/usr/bin/env node
/**
 * Live smoke for delegated cache-warming notices in the real Herdr app (README "Long commands while a child can ask",
 * ADR 0004). Pi shows back-to-back cache warms as one `Cache warmed: $<total>` line; the warms pi-subagents sends
 * while a background job or an async child runs must show the same way, not one line per warm.
 *
 * A TUI parent Pi under `cacheWarming: "streaming"` gets a large appended system prompt, so a warm pays for itself,
 * and a 60 s short cache lifetime for its model in the private config root, so a warm comes every 50 s (a shorter
 * claimed lifetime only warms earlier than the provider needs). Phase 1 starts a `sleep` background job and ends
 * the turn; phase 2 launches an async background child that a fixture extension keeps busy. Each phase waits until the
 * parent session holds at least two back-to-back delegated warm entries and then ends the wait; the screen below the
 * phase's marker must then show exactly one `Cache warmed` line, and its cost must equal the sum of the wait's warms.
 *
 * PI_SUBAGENT_LIVE_PI_WARMS_WAITS=1 runs the background-job wait against a Pi whose own warmer keeps waits warm, as a
 * later Pi might: a fixture extension makes Pi's warmer run as under "idle" (pi-subagents still reads "streaming") and
 * keeps Pi's custom-message objects stable across projections, which Pi 1.5.2's warmer needs to see an unchanged context
 * in a session with the subagent roster, and the model's cache-write price is raised so Pi's 15% idle estimate pays.
 * Both warmers then race for real; every warm cycle of the wait must hold exactly one warm, from either side.
 *
 * Needs PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking], a model with a cache
 * lifetime of at least 60 s and an API that delegated warming supports. PI_SUBAGENT_LIVE_CACHE_PROMPT_TOKENS sets the
 * appended prompt size (default 200000): its cache miss must cost at least $0.05 more than two
 * cache reads (the read it replaces and the warm). GLM 5.3 Flash needs about 900000.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { setup, writeAgent } from "./live-test-common.mjs";
import { splitLiveTestModel } from "./live-test-config.mjs";
import { readScreen, submit, terminalStatus, waitFor, withHerdrAppSpace } from "./live-test-herdr-app.mjs";

const SCRIPT_NAME = "test-live-herdr-cache-warming";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const LIVE_MODEL_ENV = "PI_SUBAGENT_LIVE_MODEL";

/** The claimed short cache lifetime: Pi warms at 90% of it, capped at the lifetime minus 10 s, so every 50 s. */
const CACHE_TTL_SECONDS = 60;

const PROMPT_TOKENS = Number(process.env.PI_SUBAGENT_LIVE_CACHE_PROMPT_TOKENS ?? 200_000);

/** Two warms at 50 s each, with room for a slow first request. */
const WARMS_TIMEOUT_MS = 240_000;

const TURN_TIMEOUT_MS = 180_000;

/** The job outlasts two warms and the screen check after them. */
const JOB_SECONDS = 150;

const USAGE_ENTRY = "subagent_cache_warm_usage";

const CHILD_NAME = "cache-warm-child";

const PI_WARMS_WAITS = process.env.PI_SUBAGENT_LIVE_PI_WARMS_WAITS === "1";

/** Two warms closer than this belong to one cycle; cycles are 50 s apart. */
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

	// Pi prices an idle refresh at a 15% chance of a next request; a high write price makes it pay.
	if (PI_WARMS_WAITS) models.providers[provider].modelOverrides[id].cost = { cacheWrite: 10, tiers: [] };
	writeFileSync(modelsPath, JSON.stringify(models, null, "\t"));

	// The ledger rows are mostly numbers: about two characters per token (measured with Claude Haiku 5.5).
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

	// The async child stays busy until its run is aborted (scripts/AGENTS.md: a stalling fixture).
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

/** The parent session: the one whose entries hold `marker`. */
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

/** The delegated warms between the assistant reply that holds `marker` and the next message the chat shows. */
function phaseWarms(entries, marker) {
	const start = entries.findLastIndex((entry) => assistantSaid(entry, marker));

	if (start < 0) return { warms: [], ended: false };

	const after = entries.slice(start + 1);
	const end = after.findIndex(shown);

	const warms = (end < 0 ? after : after.slice(0, end)).filter(
		(entry) =>
			entry.type === "custom" &&
			entry.customType === USAGE_ENTRY &&
			!entry.data.cancelled &&
			!entry.data.failed &&
			entry.data.usage.totalTokens > 0,
	);

	return { warms, ended: end >= 0 };
}

/** The `Cache warmed` costs the screen shows below the last line that holds `marker`. */
function shownWarmLines(screen, marker) {
	const lines = screen.split("\n");
	const start = lines.findLastIndex((line) => line.includes(marker));

	return lines
		.slice(start + 1)
		.flatMap((line) => [...line.matchAll(/Cache warmed: \$(\d+\.\d+)/g)].map((match) => Number(match[1])));
}

const totalCost = (warms) => warms.reduce((sum, entry) => sum + entry.data.usage.cost.total, 0);

/** Wait until the wait after `marker` has at least two back-to-back warms. */
async function waitForTwoWarms(ctx, marker, phase) {
	await waitFor(
		() => phaseWarms(parentSession(ctx, marker), marker).warms.length >= 2,
		WARMS_TIMEOUT_MS,
		`two back-to-back delegated warms (${phase})`,
	).catch((error) => {
		throw new Error(`${error.message}. Trace log: ${join(ctx.tmpRoot, "subagent-trace.log")}`, { cause: error });
	});
}

/**
 * After the wait ended, the screen below the marker must show exactly one `Cache warmed` line, with the summed cost
 * of every warm of the wait. The read comes after the wait: while an async child ran, herdr-core reads of the parent
 * terminal timed out in every try (live, 2026-11-18), and a finished wait also gives a fixed total to compare.
 */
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

/** The session holds a reply with `marker`, after a result of `toolName` when one is named. */
function replied(entries, marker, toolName) {
	const from = toolName
		? entries.findIndex(
				(entry) =>
					entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === toolName,
			)
		: 0;

	return from >= 0 && entries.slice(from).some((entry) => assistantSaid(entry, marker));
}

/** Wait until the turn ended and the session holds a reply with `marker` among its entries from index `from` on. */
async function waitForReply(ctx, pi, marker, what, from = 0) {
	await waitFor(
		() =>
			// A turn that ended reports "done" until someone looks at the terminal, then "idle".
			["idle", "done"].includes(terminalStatus(pi.terminal)) && replied(parentSession(ctx, marker).slice(from), marker),
		TURN_TIMEOUT_MS,
		what,
	).catch((error) => {
		throw new Error(`${error.message}. Parent screen:\n${readScreen(pi.terminal, { history: 80 })}`, { cause: error });
	});
}

/** How often the parent is told again to call the tool when it replied without calling it. */
const TOOL_NUDGES = 3;

/** Submit `prompt` and wait for `marker` after a result of `toolName`; a large prompt makes small models skip the call. */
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

/** Pi's own and this extension's warms of the wait after `marker`: never two in one cycle, and Pi's took part. */
function assertOneWarmerPerCycle(ctx, marker) {
	const entries = parentSession(ctx, marker);
	const start = entries.findLastIndex((entry) => assistantSaid(entry, marker));
	const after = entries.slice(start + 1);
	const end = after.findIndex(shown);

	const warms = (end < 0 ? after : after.slice(0, end))
		.filter(
			(entry) =>
				(entry.type === "usage" && entry.kind === "cache_warm") ||
				(entry.type === "custom" && entry.customType === USAGE_ENTRY && !entry.data.cancelled && !entry.data.failed),
		)
		.map((entry) => ({ at: Date.parse(entry.timestamp), by: entry.type === "usage" ? "pi" : "pi-subagents" }));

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
		`First call the background_command tool with action "start" and command "sleep ${JOB_SECONDS}". After its result, reply exactly ${jobMarker} and end your turn. ` +
			`When the job's exit message arrives later, reply exactly JOB_DONE_${token}.`,
		jobMarker,
		"background_command",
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
