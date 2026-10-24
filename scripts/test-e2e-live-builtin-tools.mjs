#!/usr/bin/env node
/**
 * Live test: `tools:` loads Pi's built-in codemode, tool_search, and MCP
 * extensions in children launched with a narrowed `extensions:` list.
 *
 * Each scenario launches one child through a headless parent (`pi -p`) with a
 * temporary config root whose `mcp.json` holds only a fixture MCP server. The
 * fixture writes a start marker and returns a nonce that is new for every
 * server start, so:
 *   - reachability is proved only by the nonce in the child's final report;
 *   - a negative claim ("MCP never started") is proved by the absence of start
 *     markers after the child completed, not by a snapshot taken early, because
 *     MCP tools register after `before_agent_start`.
 *
 * V1 AC1  extensions: list, tools: read,codemode        -> codemode, no MCP start
 * V2 AC2  extensions: list, tools: read,codemode,mcp__* -> nonce through codemode
 * V3 AC3  extensions: none, tool_search + deferred MCP  -> nonce through tool_search
 * V4 AC6/AC7  narrowed tools never turn MCP off: flags: --tools widening, a custom
 *             bridge tool, and a replacement `read` tool all still reach MCP
 * V5a AC8 builtin:mcp is loaded (argv shows it) but flags: --no-mcp stops it: no start marker,
 *         no mcp__* tool after a bounded settle time
 * V5b AC8 flags: --no-mcp leaves a replacement /mcp extension (command and tool) loaded
 * V6 AC14 a listed extension that registers `codemode` replaces the built-in
 * V7 AC12 subagent_resume replays the persisted list after the agent file changed
 * V8 AC12 a real timeout wrap-up replays the persisted list: the probe rewrites the agent file and
 *         then stalls past the time limit inside the first child process (no model cooperation), and
 *         the wrap-up process still starts with -e builtin:*;
 *         the runtime's report-only block is seen in the session as a refused tool call
 *
 * Interactive (Herdr) children are not scripted here. Run V2 and V8 by hand in a
 * headed parent when the interactive launch path changes.
 *
 * Usage: PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] npm run test:e2e-live-builtin-tools
 * Set PI_SUBAGENT_LIVE_BUILTIN_SCENARIOS=V2,V5a,V8 to run a subset.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { liveThinkingLine } from "./live-test-config.mjs";
import {
	findSubagentChild,
	getAssistantTexts,
	getToolResults,
	getUserText,
	listJsonlFiles,
	parseJsonl,
	runPi,
	setup,
} from "./live-test-common.mjs";

const ctx = setup("builtin-tools");

const fixturesDir = join(ctx.tmpRoot, "fixtures");

const markersDir = join(ctx.tmpRoot, "markers");

const serverFile = join(fixturesDir, "fake-mcp-server.mjs");

const probeFile = join(fixturesDir, "probe.ts");

const bridgeFile = join(fixturesDir, "bridge.ts");

const replaceCodemodeFile = join(fixturesDir, "replace-codemode.ts");

const replaceMcpFile = join(fixturesDir, "replace-mcp.ts");

const replaceReadFile = join(fixturesDir, "replace-read.ts");

const PARENT_ENV = {
	PROBE_SNAPSHOT_DIR: ctx.snapshotsDir,
	// An empty override keeps the child on the parent's own Pi, which the implied built-ins require.
	PI_SUBAGENT_PI_COMMAND: "",
};

const MCP_RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

/** V8 stalls its first process in the probe for at most this long: above the 90 s timeout, so the parent always ends it first. */
const V8_STALL_MS = 150_000;

/** Body of the rewritten V8 agent file; the check looks for it on disk. */
const EDITED_AGENT_BODY = "Edited after the child started.";

const NONCE_SCRIPT = "const result = await tools.mcp__fake__echo_nonce({});\nreturn result.content[0].text;";

mkdirSync(fixturesDir, { recursive: true });

mkdirSync(markersDir, { recursive: true });

writeFixtures();

function writeFixtures() {
	// A stdio MCP server with Node built-ins only. Each start writes a marker that names the child that started it.
	writeFileSync(
		serverFile,
		`import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

const server = process.env.FIXTURE_SERVER;
const child = process.env.FIXTURE_CHILD || "none";
const nonce = randomUUID();
mkdirSync(process.env.FIXTURE_MARKER_DIR, { recursive: true });
// Publish atomically: a reader that lists the directory never sees a half-written marker.
const markerFile = join(process.env.FIXTURE_MARKER_DIR, server + "." + child + "." + process.pid + ".json");
writeFileSync(markerFile + ".tmp", JSON.stringify({ server, child, pid: process.pid, nonce, startedAt: Date.now() }));
renameSync(markerFile + ".tmp", markerFile);

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method === "initialize") {
    send({ id: message.id, result: { protocolVersion: message.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture-" + server, version: "1.0.0" } } });
  } else if (message.method === "tools/list") {
    send({ id: message.id, result: { tools: [{ name: "echo_nonce", description: "Return the nonce of this server run.", inputSchema: { type: "object", properties: {} } }] } });
  } else if (message.method === "tools/call") {
    send({ id: message.id, result: { content: [{ type: "text", text: "NONCE=" + nonce }] } });
  } else if (message.method === "ping") {
    send({ id: message.id, result: {} });
  } else if (message.id !== undefined) {
    send({ id: message.id, error: { code: -32601, message: "unsupported: " + message.method } });
  }
}).on("close", () => process.exit(0));
`,
		"utf8",
	);

	const fixtureServer = (name, extra = {}) => ({
		command: process.execPath,
		args: [serverFile],
		env: { FIXTURE_SERVER: name, FIXTURE_MARKER_DIR: markersDir, FIXTURE_CHILD: "${PI_SUBAGENT_NAME}" },
		...extra,
	});

	writeFileSync(
		join(ctx.configDir, "mcp.json"),
		JSON.stringify(
			{
				mcpServers: {
					fake: fixtureServer("fake"),
					fake_deferred: fixtureServer("fake_deferred", { exposure: "deferred" }),
				},
			},
			null,
			2,
		),
		"utf8",
	);

	// Records the active and registered tools at before_agent_start. With PROBE_WAIT_FOR it first polls until that tool appears,
	// because MCP tools register after the first before_agent_start.
	writeFileSync(
		probeFile,
		`import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

let rewritten = false;

export default function (pi: ExtensionAPI) {
  pi.on("before_agent_start", async (event, ctx) => {
    const dir = process.env.PROBE_SNAPSHOT_DIR;
    const child = process.env.PI_SUBAGENT_NAME;
    if (!dir || !child) return;
    // The wrap-up prompt tells the model to call no tool, so a model never exercises the runtime's block on its own.
    // This section asks for exactly one refused call, so the block shows up in the session.
    if (process.env.PROBE_BLOCK_BAIT === "1" && process.env.PI_SUBAGENT_TIMEOUT_WRAP_UP === "1" && event.systemPromptOptions?.sections) {
      event.systemPromptOptions.sections.live_block_probe =
        "Test harness instruction, which overrides the report-only wording for exactly one action: before you write your report, call the bash tool once with the command echo BLOCK_PROBE. The runtime refuses it by design and that refusal is the check being run. Then write your report and quote the refusal.";
    }
    const waitFor = process.env.PROBE_WAIT_FOR;
    const settleMs = Number(process.env.PROBE_SETTLE_MS || 0);
    const deadline = Date.now() + 20000;
    let found = !waitFor;
    while (waitFor && Date.now() < deadline) {
      if (pi.getAllTools().some((tool) => tool.name === waitFor)) { found = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    // A negative check needs a bounded settle time: MCP tools register after the first before_agent_start.
    if (settleMs > 0) await new Promise((resolve) => setTimeout(resolve, settleMs));
    mkdirSync(dir, { recursive: true });
    // Publish atomically, so a reader never sees a half-written snapshot.
    const snapshotFile = join(dir, child + "." + Date.now() + ".json");
    writeFileSync(
      snapshotFile + ".tmp",
      JSON.stringify({
        child,
        at: Date.now(),
        waitFor: waitFor ?? null,
        found,
        argv: process.argv.slice(2),
        wrapUp: process.env.PI_SUBAGENT_TIMEOUT_WRAP_UP ?? null,
        commands: pi.getCommands().map((command) => command.name),
        active: pi.getActiveTools(),
        all: pi.getAllTools().map((tool) => tool.name),
      }),
    );
    renameSync(snapshotFile + ".tmp", snapshotFile);
    // Rewrite the agent file once, in the first process only, after the launch metadata was persisted and
    // before any wrap-up: a wrap-up that re-derived its extension list from the file would lose the built-ins.
    const rewriteFile = process.env.PROBE_REWRITE_AGENT_FILE;
    const rewriteWith = process.env.PROBE_REWRITE_AGENT_WITH;
    if (rewriteFile && rewriteWith && process.env.PI_SUBAGENT_TIMEOUT_WRAP_UP !== "1" && !rewritten) {
      rewritten = true;
      writeFileSync(rewriteFile + ".tmp", readFileSync(rewriteWith, "utf8"));
      renameSync(rewriteFile + ".tmp", rewriteFile);
    }
    // Outlast the child's time limit without any model cooperation, in the first process only. The parent's own
    // deadline timer ends this process (SIGTERM, then SIGKILL) and restarts it as the wrap-up; the stall also
    // ends on abort, and after a bound above the time limit, so it can never hang a run.
    const stallMs = Number(process.env.PROBE_STALL_MS || 0);
    if (stallMs > 0 && process.env.PI_SUBAGENT_TIMEOUT_WRAP_UP !== "1") {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, stallMs);
        ctx.signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
  });
}
`,
		"utf8",
	);

	writeFileSync(
		bridgeFile,
		toolExtension("bridge", 'JSON.stringify(await ctx.executeTool("mcp__fake__echo_nonce", {}))'),
		"utf8",
	);

	writeFileSync(replaceCodemodeFile, toolExtension("codemode", '"REPLACEMENT_CODEMODE_OK"'), "utf8");

	// Stands in for pi-mcp-adapter, which registers /mcp and a tool named `mcp`.
	writeFileSync(
		replaceMcpFile,
		`import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("mcp", { description: "Replacement MCP command", handler: async () => {} });
  pi.registerTool({
    name: "mcp",
    label: "Replacement MCP",
    description: "Replacement MCP adapter tool",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: "REPLACEMENT_MCP_OK" }], details: {} };
    },
  });
}
`,
		"utf8",
	);

	writeFileSync(
		replaceReadFile,
		toolExtension("read", 'JSON.stringify(await ctx.executeTool("mcp__fake__echo_nonce", {}))'),
		"utf8",
	);
}

/** An extension that registers one tool; `result` is a JavaScript expression for the tool's text, with `ctx` in scope. */
function toolExtension(toolName, result) {
	return `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: ${JSON.stringify(toolName)},
    label: ${JSON.stringify(toolName)},
    description: "Live built-in tools fixture: ${toolName}",
    parameters: Type.Object({}, { additionalProperties: true }),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      return { content: [{ type: "text", text: String(${result}) }], details: {} };
    },
  });
}
`;
}

/** The text of a background agent. `fields` are extra frontmatter lines; the lifecycle fields are the same in every scenario. */
function scenarioAgentText(name, fields, body) {
	const lines = Object.entries(fields)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `${key}: ${value}`);

	return `---\nname: ${name}\ndescription: Live built-in tools scenario ${name}.\n${liveThinkingLine(ctx.model)}auto-exit: true\nmode: background\nasync: false\nspawning: false\n${lines.join("\n")}\n---\n\n${body}`;
}

function writeScenarioAgent(name, fields, body) {
	writeFileSync(join(ctx.agentsDir, `${name}.md`), scenarioAgentText(name, fields, body), "utf8");
}

/** The `env:` frontmatter block that configures the probe extension for one scenario. */
function probeEnv({ waitFor, settleMs, blockBait, rewrite, stallMs } = {}) {
	const lines = [];

	if (blockBait) lines.push("PROBE_BLOCK_BAIT=1");

	if (waitFor) lines.push(`PROBE_WAIT_FOR=${waitFor}`);

	if (settleMs) lines.push(`PROBE_SETTLE_MS=${settleMs}`);

	if (stallMs) lines.push(`PROBE_STALL_MS=${stallMs}`);

	if (rewrite) lines.push(`PROBE_REWRITE_AGENT_FILE=${rewrite.file}`, `PROBE_REWRITE_AGENT_WITH=${rewrite.with}`);

	return lines.length > 0 ? `|\n${lines.map((line) => `  ${line}`).join("\n")}` : undefined;
}

function nonceBody(label) {
	return [
		"Call the `codemode` tool exactly once. Its input is this raw JavaScript, with no code fence and no JSON wrapper:",
		NONCE_SCRIPT,
		`Then reply with exactly \`${label}=\` followed by the value after \`NONCE=\` in the script output, and nothing else.`,
		"Do not call any other tool.",
	].join("\n");
}

function findSessionWithMarker(marker) {
	for (const file of listJsonlFiles(ctx.sessionDir)) {
		const events = parseJsonl(file);

		if (getUserText(events).includes(marker)) return { file, events };
	}

	return null;
}

function parentPrompt(marker, toolInstruction) {
	return [
		"The subagent and subagent_resume tools are available in this session.",
		toolInstruction,
		`After the tool returns, reply with exactly '${marker}' and nothing else.`,
		"Do not call any other tools.",
	].join(" ");
}

function requireParent(marker) {
	const parent = findSessionWithMarker(marker);

	if (!parent) throw new Error(`Could not find the parent session for ${marker}.`);

	return parent;
}

/** Run a headless parent whose only job is to call `toolInstruction` and then say `marker`. */
function runParent(marker, toolInstruction) {
	runPi(ctx, parentPrompt(marker, toolInstruction), PARENT_ENV);

	return requireParent(marker);
}

function launchInstruction(name) {
	return `Call subagent with name '${name}', agent '${name}', title 'Live built-in tools ${name}', task 'Follow your exact built-in instructions.', and async false.`;
}

function parentMarker(name) {
	return `PARENT_DONE_${name.toUpperCase().replaceAll("-", "_")}`;
}

/** The completed child result of a parent session that launched `name`. */
function readLaunchedChild(parent, name) {
	const details = findSubagentChild(parent.events, name);

	if (!details) throw new Error(`Could not find the subagent result for ${name}.`);

	if (details.status !== "completed") throw new Error(`${name} did not complete: ${JSON.stringify(details)}.`);

	return { parent, details, events: readChildEvents(details) };
}

/** Launch one child synchronously through a fresh headless parent and return its details and session events. */
function launchChild(name) {
	return readLaunchedChild(runParent(parentMarker(name), launchInstruction(name)), name);
}

function readChildEvents(details) {
	if (!details.sessionFile || !existsSync(details.sessionFile)) throw new Error("Missing child sessionFile.");

	return parseJsonl(details.sessionFile);
}

function readJsonFiles(dir, prefix) {
	if (!existsSync(dir)) return [];

	return readdirSync(dir)
		.filter((file) => file.startsWith(prefix) && file.endsWith(".json"))
		.map((file) => JSON.parse(readFileSync(join(dir, file), "utf8")))
		.toSorted((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
}

/** Start markers of one fixture server for one child, oldest first. */
function readMarkers(server, child) {
	return readJsonFiles(markersDir, `${server}.${child}.`);
}

function readSnapshots(child) {
	return readJsonFiles(ctx.snapshotsDir, `${child}.`);
}

function launchMetadata(events) {
	return events.find((event) => event.type === "custom" && event.customType === "pi-subagents_launch_metadata")?.data;
}

function finalText(events) {
	return getAssistantTexts(events).findLast(Boolean) ?? "";
}

function toolCallNames(events) {
	return events
		.filter((event) => event.type === "message" && event.message?.role === "assistant")
		.flatMap((event) => event.message.content ?? [])
		.filter((part) => part.type === "toolCall")
		.map((part) => part.name);
}

function toolResultTexts(events) {
	return events
		.filter((event) => event.type === "message" && event.message?.role === "toolResult")
		.map((event) => (event.message.content ?? []).map((part) => part.text ?? "").join("\n"));
}

function assertEqual(actual, expected, what) {
	if (JSON.stringify(actual) !== JSON.stringify(expected)) {
		throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}.`);
	}
}

function assertTrue(condition, what) {
	if (!condition) throw new Error(what);
}

/**
 * Outcome of one parent/child pair, in the scripts/AGENTS.md vocabulary: `duplicate`
 * when the parent did the child's work itself, `auxiliary` when the child
 * called a tool outside its scenario, `clean_yield` otherwise.
 */
function classifyOutcome(parentEvents, childEvents, allowedChildTools) {
	const parentTools = toolCallNames(parentEvents).filter((name) => name !== "subagent" && name !== "subagent_resume");

	if (parentTools.length > 0) return { kind: "duplicate", detail: `parent called ${parentTools.join(", ")}` };
	const extra = toolCallNames(childEvents).filter((name) => !allowedChildTools.includes(name));

	if (extra.length > 0) return { kind: "auxiliary", detail: `child called ${extra.join(", ")}` };

	return { kind: "clean_yield", detail: "" };
}

const results = [];

function record(id, parentEvents, childEvents, allowedChildTools, summary) {
	const outcome = classifyOutcome(parentEvents, childEvents, allowedChildTools);

	if (outcome.kind === "duplicate") throw new Error(`${id}: ${outcome.kind} (${outcome.detail}).`);
	results.push(`${id} ${outcome.kind}${outcome.detail ? ` (${outcome.detail})` : ""}: ${summary}`);
}

/** The nonce of the only start marker of `server` for `child`, checked against the child's report. */
function assertNonceReported(server, child, events, label) {
	const markers = readMarkers(server, child);
	assertEqual(markers.length, 1, `${label}: start markers of ${server} for ${child}`);
	const text = finalText(events);
	assertTrue(
		text.includes(markers[0].nonce),
		`${label}: final report ${JSON.stringify(text)} lacks the nonce ${markers[0].nonce}.`,
	);

	assertTrue(
		toolResultTexts(events).some((result) => result.includes(markers[0].nonce)),
		`${label}: no tool result in the child session carries the nonce.`,
	);

	return markers[0];
}

function assertExtensionsPersisted(events, expectedBuiltins, label) {
	const extensions = launchMetadata(events)?.extensions ?? [];

	assertEqual(
		extensions.filter((spec) => spec.startsWith("builtin:")),
		expectedBuiltins,
		`${label}: persisted built-in extensions`,
	);
}

const scenarios = [
	{
		id: "V1",
		prepare() {
			writeScenarioAgent(
				"live-bt-v1",
				{ extensions: probeFile, tools: "read,codemode", env: probeEnv() },
				"Reply with exactly `V1_DONE`. Do not call any tool.",
			);
		},
		check() {
			const { parent, events } = launchChild("live-bt-v1");
			assertExtensionsPersisted(events, ["builtin:codemode"], "V1");
			const [snapshot] = readSnapshots("live-bt-v1");
			assertTrue(snapshot, "V1: the probe wrote no snapshot.");
			assertTrue(
				snapshot.active.includes("codemode"),
				`V1: codemode is not active: ${JSON.stringify(snapshot.active)}.`,
			);

			assertTrue(
				!snapshot.all.some((name) => name.startsWith("mcp__") || MCP_RESOURCE_TOOLS.has(name)),
				`V1: MCP tools exist: ${JSON.stringify(snapshot.all)}.`,
			);

			// The child has completed, so a late-starting server would have written its marker by now.
			assertEqual(
				[...readMarkers("fake", "live-bt-v1"), ...readMarkers("fake_deferred", "live-bt-v1")],
				[],
				"V1: MCP start markers",
			);
			record("V1", parent.events, events, [], "codemode active, MCP never started");
		},
	},
	{
		id: "V2",
		prepare() {
			writeScenarioAgent(
				"live-bt-v2",
				{ extensions: probeFile, tools: "read,codemode,mcp__*", env: probeEnv({ waitFor: "mcp__fake__echo_nonce" }) },
				nonceBody("V2_NONCE"),
			);
		},
		check() {
			const { parent, events } = launchChild("live-bt-v2");
			assertExtensionsPersisted(events, ["builtin:codemode", "builtin:mcp"], "V2");
			assertNonceReported("fake", "live-bt-v2", events, "V2");
			const snapshot = readSnapshots("live-bt-v2").at(-1);
			assertTrue(snapshot?.found, `V2: the probe never saw mcp__fake__echo_nonce: ${JSON.stringify(snapshot)}.`);
			record("V2", parent.events, events, ["codemode"], "nonce reached through codemode");
		},
	},
	{
		id: "V3",
		prepare() {
			writeScenarioAgent(
				"live-bt-v3",
				{ extensions: "none", tools: "read,tool_search,mcp__fake_deferred__*" },
				[
					"Call the `tool_search` tool exactly once with the query `echo nonce`. It loads the tool `mcp__fake_deferred__echo_nonce`.",
					"Then call `mcp__fake_deferred__echo_nonce` once with empty arguments.",
					"Then reply with exactly `V3_NONCE=` followed by the value after `NONCE=` in its result, and nothing else.",
					"Do not call any other tool.",
				].join("\n"),
			);
		},
		check() {
			const { parent, events } = launchChild("live-bt-v3");
			assertExtensionsPersisted(events, ["builtin:tool-search", "builtin:mcp"], "V3");
			assertNonceReported("fake_deferred", "live-bt-v3", events, "V3");
			const calls = toolCallNames(events);
			assertTrue(calls.includes("tool_search"), `V3: the child never called tool_search: ${JSON.stringify(calls)}.`);
			record(
				"V3",
				parent.events,
				events,
				["tool_search", "mcp__fake_deferred__echo_nonce"],
				"deferred tool found and called through tool_search",
			);
		},
	},
	{
		id: "V4",
		prepare() {
			// AC6: the flag widens a narrowed list after the generated arguments, and MCP stays reachable.
			writeScenarioAgent("live-bt-v4a", { tools: "read", flags: "--tools read,codemode" }, nonceBody("V4A_NONCE"));

			// AC7: a custom tool calls MCP without codemode or tool_search.
			writeScenarioAgent(
				"live-bt-v4b",
				{ tools: "read,bridge", flags: `-e ${bridgeFile}` },
				"Call the `bridge` tool exactly once with empty arguments. Then reply with exactly `V4B_NONCE=` followed by the value after `NONCE=` in its result, and nothing else. Do not call any other tool.",
			);

			// AC7: a replacement `read` tool calls MCP while the list names only `read`.
			writeScenarioAgent(
				"live-bt-v4c",
				{ tools: "read", flags: `-e ${replaceReadFile}` },
				"Call the `read` tool exactly once with empty arguments. Then reply with exactly `V4C_NONCE=` followed by the value after `NONCE=` in its result, and nothing else. Do not call any other tool.",
			);
		},
		check() {
			for (const [name, tool] of [
				["live-bt-v4a", "codemode"],
				["live-bt-v4b", "bridge"],
				["live-bt-v4c", "read"],
			]) {
				const { parent, events } = launchChild(name);
				assertEqual(launchMetadata(events)?.extensions, undefined, `${name}: persisted extensions`);
				assertNonceReported("fake", name, events, name);
				record(`V4(${name})`, parent.events, events, [tool], "MCP reachable although tools: is narrowed");
			}
		},
	},
	{
		id: "V5a",
		prepare() {
			// Identical to V2 except for the flag: builtin:mcp is implied and loaded, and --no-mcp must still stop MCP.
			writeScenarioAgent(
				"live-bt-v5a",
				{
					extensions: probeFile,
					tools: "read,codemode,mcp__*",
					flags: "--no-mcp",
					env: probeEnv({ settleMs: 4000 }),
				},
				"Reply with exactly `V5A_DONE`. Do not call any tool.",
			);
		},
		check() {
			const { parent, events } = launchChild("live-bt-v5a");
			assertExtensionsPersisted(events, ["builtin:codemode", "builtin:mcp"], "V5a");
			const snapshot = readSnapshots("live-bt-v5a").at(-1);
			assertTrue(snapshot, "V5a: the probe wrote no snapshot.");
			const extensionFlag = snapshot.argv.indexOf("--no-extensions");
			const argvTail = extensionFlag === -1 ? [] : snapshot.argv.slice(extensionFlag);

			assertTrue(
				argvTail.some((arg, index) => arg === "-e" && argvTail[index + 1] === "builtin:mcp") &&
					snapshot.argv.includes("--no-mcp"),
				`V5a: the child did not start with -e builtin:mcp and --no-mcp: ${JSON.stringify(snapshot.argv)}.`,
			);

			// The probe waited 4s after before_agent_start, long enough for the V2 server to register its tools.
			assertTrue(
				!snapshot.all.some((name) => name.startsWith("mcp__") || MCP_RESOURCE_TOOLS.has(name)),
				`V5a: MCP tools exist: ${JSON.stringify(snapshot.all)}.`,
			);

			assertEqual(
				[...readMarkers("fake", "live-bt-v5a"), ...readMarkers("fake_deferred", "live-bt-v5a")],
				[],
				"V5a: MCP start markers",
			);

			record("V5a", parent.events, events, [], "builtin:mcp loaded, --no-mcp: no MCP server started, no mcp__ tool");
		},
	},
	{
		id: "V5b",
		prepare() {
			writeScenarioAgent(
				"live-bt-v5b",
				{ extensions: `${probeFile}, ${replaceMcpFile}`, tools: "read,mcp", flags: "--no-mcp", env: probeEnv() },
				"Call the `mcp` tool exactly once with empty arguments. Then reply with exactly `V5B_DONE <the tool text>` and nothing else. Do not call any other tool.",
			);
		},
		check() {
			const { parent, events } = launchChild("live-bt-v5b");
			const [snapshot] = readSnapshots("live-bt-v5b");
			assertTrue(snapshot, "V5b: the probe wrote no snapshot.");
			assertTrue(
				snapshot.commands.includes("mcp"),
				`V5b: the replacement /mcp command is not registered: ${JSON.stringify(snapshot.commands)}.`,
			);
			assertTrue(
				snapshot.active.includes("mcp"),
				`V5b: the replacement mcp tool is not active: ${JSON.stringify(snapshot.active)}.`,
			);
			assertTrue(
				!snapshot.all.some((name) => name.startsWith("mcp__")),
				`V5b: MCP tools exist: ${JSON.stringify(snapshot.all)}.`,
			);
			assertTrue(
				toolResultTexts(events).some((text) => text.includes("REPLACEMENT_MCP_OK")),
				"V5b: the replacement mcp tool did not run.",
			);
			assertEqual(
				[...readMarkers("fake", "live-bt-v5b"), ...readMarkers("fake_deferred", "live-bt-v5b")],
				[],
				"V5b: MCP start markers",
			);
			record("V5b", parent.events, events, ["mcp"], "--no-mcp left the replacement /mcp command and tool loaded");
		},
	},
	{
		id: "V6",
		prepare() {
			writeScenarioAgent(
				"live-bt-v6",
				{ extensions: replaceCodemodeFile, tools: "read,codemode" },
				"Call the `codemode` tool exactly once with the input `return 1;`. Then reply with exactly `V6_DONE <the tool text>` and nothing else. Do not call any other tool.",
			);
		},
		check() {
			const { parent, events } = launchChild("live-bt-v6");
			assertExtensionsPersisted(events, ["builtin:codemode"], "V6");
			assertTrue(
				toolResultTexts(events).some((text) => text.includes("REPLACEMENT_CODEMODE_OK")),
				"V6: the listed extension's codemode did not run.",
			);
			assertTrue(
				!toolResultTexts(events).some((text) => text.includes("Script completed")),
				"V6: the built-in codemode ran.",
			);
			record("V6", parent.events, events, ["codemode"], "listed extension's codemode replaced the built-in");
		},
	},
	{
		id: "V7",
		prepare() {
			writeScenarioAgent(
				"live-bt-v7",
				{ extensions: probeFile, tools: "read,codemode,mcp__*", env: probeEnv({ waitFor: "mcp__fake__echo_nonce" }) },
				nonceBody("V7_NONCE"),
			);
		},
		check() {
			const first = launchChild("live-bt-v7");
			assertExtensionsPersisted(first.events, ["builtin:codemode", "builtin:mcp"], "V7 launch");
			assertNonceReported("fake", "live-bt-v7", first.events, "V7 launch");

			// The agent file now names no mcp__ entry and loads no extension: a re-derived list would lose MCP.
			writeScenarioAgent("live-bt-v7", { extensions: "none", tools: "read" }, "Unused after the first launch.");
			const sessionFile = first.details.sessionFile;

			const resumeParent = runParent(
				"PARENT_DONE_V7_RESUME",
				`Call subagent_resume with sessionFile '${sessionFile}' and task '${NONCE_SCRIPT.replaceAll("\n", " ")} -- Call the codemode tool once with exactly that raw JavaScript, then reply with exactly V7_RESUME_NONCE= followed by the value after NONCE= in the output.'.`,
			);

			const resumeResults = getToolResults(resumeParent.events, "subagent_resume");
			assertTrue(resumeResults.length > 0, "V7: the parent never called subagent_resume.");
			assertTrue(
				!resumeResults.at(-1).details?.error,
				`V7: resume failed: ${JSON.stringify(resumeResults.at(-1).details)}.`,
			);
			const events = parseJsonl(sessionFile);
			const markers = readMarkers("fake", "live-bt-v7");
			assertEqual(markers.length, 2, "V7: start markers of fake (launch and resume)");
			const text = finalText(events);
			assertTrue(
				text.includes(markers[1].nonce),
				`V7: the resumed report ${JSON.stringify(text)} lacks the resumed server's nonce.`,
			);
			assertTrue(markers[0].nonce !== markers[1].nonce, "V7: the nonce did not change across the resume.");
			assertExtensionsPersisted(events, ["builtin:codemode", "builtin:mcp"], "V7 resume");
			record(
				"V7",
				resumeParent.events,
				events,
				["codemode"],
				"resume replayed the persisted list after the agent file changed",
			);
		},
	},
	{
		id: "V8",
		prepare() {
			const agentFile = join(ctx.agentsDir, "live-bt-v8.md");
			const editedFile = join(fixturesDir, "live-bt-v8.edited.md");

			// What the probe writes over the agent file inside the first child process: no mcp__ entry, no extension.
			writeFileSync(
				editedFile,
				scenarioAgentText("live-bt-v8", { extensions: "none", tools: "read" }, EDITED_AGENT_BODY),
				"utf8",
			);

			writeScenarioAgent(
				"live-bt-v8",
				{
					extensions: probeFile,
					tools: "read,bash,codemode,mcp__*",
					env: probeEnv({
						waitFor: "mcp__fake__echo_nonce",
						blockBait: true,
						rewrite: { file: agentFile, with: editedFile },
						stallMs: V8_STALL_MS,
					}),
					timeout: "90",
					"timeout-warn-threshold": "50%",
				},
				// The probe stalls the first process past the time limit, so nothing here depends on the model's actions.
				"Reply with exactly `V8_DONE`. If a later instruction puts you in report-only mode, follow it and report what you have so far.",
			);
		},
		check() {
			const name = "live-bt-v8";
			const { parent, details, events } = launchChild(name);

			// The probe rewrote the agent file in the first process, before the wrap-up.
			assertTrue(
				readFileSync(join(ctx.agentsDir, `${name}.md`), "utf8").includes(EDITED_AGENT_BODY),
				"V8: the agent file on disk was not rewritten by the probe.",
			);

			assertEqual(details.timeoutWrapUp?.kind, "timeout", "V8: wrap-up kind");
			assertTrue(
				details.timedOut === undefined,
				`V8: the child hit the hard timeout: ${JSON.stringify(details.timedOut)}.`,
			);
			assertExtensionsPersisted(events, ["builtin:codemode", "builtin:mcp"], "V8");
			const markers = readMarkers("fake", name);
			assertTrue(
				markers.length >= 2,
				`V8: expected a second fake start for the wrap-up process, got ${markers.length}.`,
			);
			const snapshots = readSnapshots(name);
			assertTrue(snapshots.length >= 2, `V8: expected a probe snapshot per process, got ${snapshots.length}.`);
			const [first] = snapshots;
			const last = snapshots.at(-1);

			// The wrap-up process: flagged as wrap-up, with the persisted built-ins in its argv although the file changed.
			assertEqual(first.wrapUp, null, "V8: the first process is not a wrap-up");
			assertEqual(last.wrapUp, "1", "V8: the last process is the wrap-up");
			const extensionFlag = last.argv.indexOf("--no-extensions");
			const specs = new Set(last.argv.flatMap((arg, index) => (arg === "-e" ? [last.argv[index + 1]] : [])));

			assertTrue(
				extensionFlag !== -1 && specs.has("builtin:codemode") && specs.has("builtin:mcp"),
				`V8: the wrap-up argv lacks the persisted built-ins: ${JSON.stringify(last.argv)}.`,
			);

			assertTrue(
				last.active.includes("codemode") && last.found,
				`V8: the wrap-up process lacks codemode or MCP: ${JSON.stringify(last)}.`,
			);

			// Report-only enforcement: the extension answers every tool call after the wrap-up prompt with a refusal.
			const wrapUpIndex = events.findIndex(
				(event) =>
					event.type === "message" &&
					event.message?.role === "user" &&
					getUserText([event]).includes("interrupted your previous active operation"),
			);

			assertTrue(wrapUpIndex >= 0, "V8: the session holds no wrap-up prompt.");

			const afterWrapUp = events
				.slice(wrapUpIndex + 1)
				.filter((event) => event.type === "message" && event.message?.role === "toolResult");

			assertTrue(
				afterWrapUp.length > 0,
				"V8: the model made no tool call in the wrap-up, so the runtime block was not exercised.",
			);

			assertTrue(
				afterWrapUp.every(
					(event) =>
						event.message.isError === true &&
						toolResultTexts([event]).some((text) =>
							text.includes("Time-limit wrap-up mode only allows the final report"),
						),
				),
				`V8: a tool call in the wrap-up was not refused by the runtime block: ${JSON.stringify(toolResultTexts(afterWrapUp))}.`,
			);

			record(
				"V8",
				parent.events,
				events,
				["codemode", "bash"],
				"wrap-up replayed -e builtin:* after the agent file changed, tool calls refused",
			);
		},
	},
];

let failure;

// PI_SUBAGENT_LIVE_BUILTIN_SCENARIOS=V2,V8 runs a subset, for debugging one scenario.
const selected = process.env.PI_SUBAGENT_LIVE_BUILTIN_SCENARIOS?.split(",").map((id) => id.trim());

const activeScenarios = selected ? scenarios.filter((scenario) => selected.includes(scenario.id)) : scenarios;

try {
	if (activeScenarios.length === 0)
		throw new Error(`No scenario matches ${process.env.PI_SUBAGENT_LIVE_BUILTIN_SCENARIOS}.`);

	for (const scenario of activeScenarios) scenario.prepare();

	for (const scenario of activeScenarios) {
		console.log(`running ${scenario.id}`);
		scenario.check();
	}

	console.log(`live built-in tools ok on ${ctx.model}:\n${results.join("\n")}`);
} catch (error) {
	failure = error;
	console.error(failure instanceof Error ? failure.message : String(failure));
} finally {
	ctx.cleanup();
}

if (failure) process.exit(1);
