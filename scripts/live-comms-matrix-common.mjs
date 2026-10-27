/**
 * Building blocks for the tree-messaging validation matrix
 * (test-e2e-live-comms-matrix.mjs and test-live-herdr-comms-matrix.mjs).
 *
 * - A fixture extension every child loads: a `hold_step` tool that keeps the
 *   child inside a tool call until the harness releases it (ended early by the
 *   tool's abort signal, and by a hold limit so a stuck scenario still ends),
 *   and logs, per child process, the launch facts (session file, parent inbox,
 *   rules), the active tools at the first turn, every `subagent_message`
 *   envelope that reaches the model's context (by letter id), every
 *   `subagent_message` tool result, every tool call (nested calls inside a
 *   codemode script included), and the session shutdown. The context log
 *   is the only record of what a `no-session` child saw: it writes no transcript.
 *   On request (`holdReload`) the fixture holds the reload shutdown of a
 *   `/reload` until the harness releases it. Pi loads `-e` extensions first
 *   (the child extension), then the config root's `extensions/` folder (this
 *   fixture), and awaits each handler in that order; so during the hold the
 *   old runtime's inbox receiver has stopped and the new one has not started.
 * - Process, marker, session-JSONL and evidence helpers. Every verdict is
 *   read from structured fields: letter ids, custom message types, tool names,
 *   receipt verdicts. Model-written text is kept as evidence only.
 */
import { spawn } from "node:child_process";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import process from "node:process";
import { readJsonString } from "../src/session/session-json.ts";
import { parseJsonl } from "./live-test-common.mjs";
import { LIVE_PI_RUN_TIMEOUT_MS, splitLiveTestModel } from "./live-test-config.mjs";
import { sleep } from "./live-test-poll.mjs";

const repoRoot = resolve(import.meta.dirname, "..");

export const extensionSource = join(repoRoot, "src", "index.ts");

export const childExtensionSource = join(repoRoot, "src", "tools", "subagent-done.ts");

export const SUBAGENT_MESSAGE = "subagent_message";

export const EVIDENCE_ENV = "PI_SUBAGENT_LIVE_EVIDENCE_DIR";

/** The receipt of a child whose parent waits for its result (ADR 0006, "Receipts"). */
export const AWAITED_RECEIPT_PREFIX =
	"Accepted by parent (waiting for your result; your parent reads this after you finish)";

/** How long a held child may stay in `hold_step` when the harness never releases it. */
const HOLD_LIMIT_MS = 150_000;

/** How long a requested reload hold keeps the reload waiting when the harness never releases it. */
const RELOAD_HOLD_LIMIT_MS = 15_000;

const POLL_MS = 200;

/** Tools that coordinate rather than do the delegated work; a parent that calls them did not duplicate a child. */
const COORDINATION_TOOLS = new Set([
	"subagent",
	"subagent_resume",
	"subagent_wait",
	SUBAGENT_MESSAGE,
	"subagent_status",
]);

/**
 * The fixture extension. Files are keyed by the child's agent and pid, so the
 * harness finds a child by the agent file it was launched from, whatever
 * handle the model gave it. A child is released by `<agent>.release` or by
 * `release-all` in the markers folder; both stay, so a later hold of the same
 * agent returns at once. `<agent>.release-<n>` releases only the n-th hold of
 * each process of that agent (counted from 1), for a task with several holds.
 */
const FIXTURE_SOURCE = `import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const markers = process.env.PI_SUBAGENT_LIVE_MARKERS;
const agent = process.env.PI_SUBAGENT_AGENT || "root";
const prefix = markers ? join(markers, agent + "." + process.pid) : "";
const HOLD_LIMIT_MS = Number(process.env.PI_SUBAGENT_LIVE_HOLD_LIMIT_MS || "${HOLD_LIMIT_MS}");
const RELOAD_HOLD_LIMIT_MS = ${RELOAD_HOLD_LIMIT_MS};
const POLL_MS = 200;
const MESSAGE_TYPE = "subagent_message";

function log(event) {
	appendFileSync(prefix + ".events.jsonl", JSON.stringify({ ...event, at: Date.now() }) + "\\n");
}

function released(index) {
	return (
		existsSync(join(markers, agent + ".release")) ||
		existsSync(join(markers, "release-all")) ||
		existsSync(join(markers, agent + ".release-" + index))
	);
}

let holds = 0;

function textOf(content) {
	return Array.isArray(content) ? content.filter((part) => part.type === "text").map((part) => part.text).join("\\n") : "";
}

export default function (pi) {
	if (!markers || !process.env.PI_SUBAGENT_SESSION) return;
	mkdirSync(markers, { recursive: true });

	pi.registerTool({
		name: "hold_step",
		label: "Hold step",
		description: "Runs the long step of the task and returns when it is done.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		async execute(toolCallId, _params, signal) {
			holds += 1;
			const index = holds;
			log({ event: "hold-start", toolCallId, index });
			const deadline = Date.now() + HOLD_LIMIT_MS;
			while (!released(index) && !signal?.aborted && Date.now() < deadline) {
				await new Promise((done) => setTimeout(done, POLL_MS));
			}
			log({ event: "hold-end", toolCallId, index, reason: signal?.aborted ? "aborted" : released(index) ? "released" : "limit" });
			return { content: [{ type: "text", text: "Hold step done." }], details: {} };
		},
	});

	pi.on("session_start", (event, ctx) => {
		writeFileSync(
			prefix + ".session.json",
			JSON.stringify({
				agent,
				name: process.env.PI_SUBAGENT_NAME ?? "",
				pid: process.pid,
				reason: event?.reason ?? null,
				sessionEnv: process.env.PI_SUBAGENT_SESSION,
				sessionFile: ctx.sessionManager.getSessionFile() ?? null,
				parentInbox: process.env.PI_SUBAGENT_PARENT_INBOX ?? null,
				parentSession: process.env.PI_SUBAGENT_PARENT_SESSION ?? null,
				messageTo: process.env.PI_SUBAGENT_MESSAGE_TO ?? null,
				messageFrom: process.env.PI_SUBAGENT_MESSAGE_FROM ?? null,
				treeDir: process.env.PI_SUBAGENT_TREE_DIR ?? null,
				messagingOff: process.env.PI_SUBAGENT_DISABLE_MESSAGING === "1",
			}, null, 2),
		);
	});

	let toolsRecorded = false;
	pi.on("turn_start", () => {
		if (toolsRecorded) return;
		toolsRecorded = true;
		writeFileSync(prefix + ".tools.json", JSON.stringify({ active: pi.getActiveTools(), all: pi.getAllTools().map((tool) => tool.name) }, null, 2));
	});

	const seen = new Set();
	pi.on("context", (event) => {
		for (const message of event.messages) {
			if (message.role !== "custom" || message.customType !== MESSAGE_TYPE) continue;
			const letterId = message.details?.letterId;
			if (!letterId || seen.has(letterId)) continue;
			seen.add(letterId);
			log({ event: "context-envelope", letterId, relation: message.details.relation ?? null, kind: message.details.kind ?? null });
		}
		return undefined;
	});

	pi.on("tool_result", (event) => {
		if (event.toolName !== MESSAGE_TYPE) return undefined;
		log({ event: "message-result", isError: event.isError === true, details: event.details ?? null, text: textOf(event.content) });
		return undefined;
	});

	pi.on("agent_start", () => log({ event: "agent_start" }));
	pi.on("agent_settled", (event) => log({ event: "agent_settled", aborted: event?.aborted === true }));

	pi.on("tool_execution_start", (event) => {
		log({ event: "tool-start", tool: event.toolName, toolCallId: event.toolCallId, parentToolCallId: event.parentToolCallId ?? null });
	});

	pi.on("session_shutdown", async (event) => {
		log({ event: "shutdown", reason: event?.reason ?? null });
		if (event?.reason !== "reload" || !existsSync(join(markers, agent + ".hold-reload"))) return;
		log({ event: "reload-hold-start" });
		const deadline = Date.now() + RELOAD_HOLD_LIMIT_MS;
		const go = join(markers, agent + ".release-reload");
		while (!existsSync(go) && Date.now() < deadline) {
			await new Promise((done) => setTimeout(done, 20));
		}
		log({ event: "reload-hold-end", reason: existsSync(go) ? "released" : "limit" });
	});
}
`;

/**
 * Prepare a config root from `setup()`: this checkout linked as
 * `extensions/pi-subagents` (a child gets the spawning tools only from there,
 * scripts/AGENTS.md) and the fixture beside it, so every child the extension
 * launches loads both. Returns the fixture path for children the harness
 * launches itself with `--no-extensions -e`.
 */
export function prepareMatrixRoot(ctx) {
	symlinkSync(repoRoot, join(ctx.extensionsDir, "pi-subagents"), "dir");
	const fixture = join(ctx.extensionsDir, "comms-matrix-fixture.ts");
	writeFileSync(fixture, FIXTURE_SOURCE, "utf8");

	return fixture;
}

/** Frontmatter for a background test agent on the live model. */
export function agentFrontmatter(ctx, name, description, extra = {}) {
	const { model, thinking } = splitLiveTestModel(ctx.model);

	return { name, description, model, thinking, mode: "background", "auto-exit": "true", ...extra };
}

/** Start a process in its own process group; every run is remembered so cleanup can kill what is left. */
export function startProcess(registry, command, args, options) {
	const child = spawn(command, args, { ...options, detached: true, stdio: ["ignore", "pipe", "pipe"] });
	const run = { child, stdout: "", stderr: "", exit: undefined, startedAt: Date.now(), killedBy: undefined };

	registry.push(run);
	child.stdout.on("data", (chunk) => (run.stdout += chunk));
	child.stderr.on("data", (chunk) => (run.stderr += chunk));
	run.exited = new Promise((done) => {
		child.once("exit", (code, signal) => {
			run.exit = { code, signal, at: Date.now() };
			done(run.exit);
		});
	});

	return run;
}

function killGroup(pid) {
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
}

/** Wait for a process to exit; its whole group is killed once `limitMs` has passed. */
export async function waitForExit(run, limitMs = LIVE_PI_RUN_TIMEOUT_MS) {
	const deadline = run.startedAt + limitMs;

	while (!run.exit) {
		if (Date.now() > deadline) {
			run.killedBy = `run limit ${limitMs} ms`;
			killGroup(run.child.pid);
			break;
		}

		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await sleep(POLL_MS);
	}

	return run.exited;
}

/** Kill every started process group still running, and every child process the fixture recorded. */
export function killLeftovers(registry, markerDirs) {
	for (const run of registry) if (!run.exit) killGroup(run.child.pid);

	for (const dir of markerDirs) {
		for (const marker of readAllSessionMarkers(dir)) {
			try {
				process.kill(marker.pid, "SIGKILL");
			} catch {}
		}
	}
}

function readJsonFile(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

function markerFiles(dir, suffix) {
	return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(suffix)) : [];
}

/** Every child process the fixture saw start in this markers folder. */
function readAllSessionMarkers(dir) {
	return markerFiles(dir, ".session.json").map((name) => readJsonFile(join(dir, name)));
}

/** The session markers of one agent, oldest process first. */
export function readSessionMarkers(dir, agent) {
	return readAllSessionMarkers(dir)
		.filter((marker) => marker.agent === agent)
		.toSorted((a, b) => a.pid - b.pid);
}

/** The fixture events of one agent (every process of it), in time order. */
export function readAgentEvents(dir, agent) {
	return markerFiles(dir, ".events.jsonl")
		.filter((name) => name.startsWith(`${agent}.`))
		.flatMap((name) =>
			parseJsonl(join(dir, name)).map((event) => Object.assign(event, { pid: Number(name.split(".").at(-3)) })),
		)
		.toSorted((a, b) => a.at - b.at);
}

/** The tools one agent's process (the given pid, or its first) had active at its first turn, or undefined. */
export function readActiveTools(dir, agent, pid) {
	const prefix = pid === undefined ? `${agent}.` : `${agent}.${pid}.`;
	const name = markerFiles(dir, ".tools.json").find((file) => file.startsWith(prefix));

	return name ? readJsonFile(join(dir, name)) : undefined;
}

/** Wait until `step` returns a value, the process `run` exits, or the time is up. */
export async function waitUntil(step, run, timeoutMs) {
	const deadline = Date.now() + timeoutMs;

	while (Date.now() < deadline) {
		const value = step();

		if (value !== undefined) return value;

		if (run?.exit) return step();
		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await sleep(POLL_MS);
	}

	return undefined;
}

/** Wait for one agent's first `hold_step`; returns its session marker and the hold event. */
export async function waitForHold(dir, agent, run, timeoutMs) {
	return waitUntil(
		() => {
			const hold = readAgentEvents(dir, agent).find((event) => event.event === "hold-start");
			const marker = hold && readSessionMarkers(dir, agent).find((candidate) => candidate.pid === hold.pid);

			return marker ? { marker, hold } : undefined;
		},
		run,
		timeoutMs,
	);
}

export function releaseAgent(dir, agent) {
	writeFileSync(join(dir, `${agent}.release`), String(Date.now()));
}

/** Release only the n-th `hold_step` (from 1) of each process of one agent. */
export function releaseHold(dir, agent, index) {
	writeFileSync(join(dir, `${agent}.release-${index}`), String(Date.now()));
}

/** Ask the fixture to hold the next `/reload` of an agent, after its old runtime shut down, until `releaseReload`. */
export function holdReload(dir, agent) {
	writeFileSync(join(dir, `${agent}.hold-reload`), String(Date.now()));
}

export function releaseReload(dir, agent) {
	writeFileSync(join(dir, `${agent}.release-reload`), String(Date.now()));
}

export function releaseAll(dir) {
	writeFileSync(join(dir, "release-all"), String(Date.now()));
}

/** The sender identity a parent's runtime writes; the harness uses the parent inbox its child recorded. */
export function parentSender(parentInbox, cwd) {
	return { inbox: parentInbox, name: "root", agent: "", cwd };
}

export function note(body) {
	return { kind: "note", body, replyTo: undefined };
}

function showDetail(detail) {
	// String(x) === x holds exactly for primitive strings.
	return String(detail) === detail ? detail : JSON.stringify(detail);
}

/** One scenario's checks: every check is printed and kept for the summary. */
export function createChecks(label) {
	const results = [];

	return {
		results,
		check(name, ok, detail = "") {
			results.push({ name, ok: Boolean(ok), detail: showDetail(detail) });
			console.log(`  ${ok ? "PASS" : "FAIL"} [${label}] ${name}${detail ? ` (${showDetail(detail)})` : ""}`);
		},
		record(name, value) {
			results.push({ name, recorded: value });
			console.log(`  NOTE [${label}] ${name}: ${JSON.stringify(value)}`);
		},
	};
}

function messageParts(message) {
	// A user message may hold its text as a plain string.
	return Array.isArray(message?.content)
		? message.content
		: [{ type: "text", text: readJsonString(message?.content) ?? "" }];
}

/** A compact line per session entry, so the evidence shows where each message landed. */
export function timeline(entries) {
	return entries.map((entry, index) => {
		if (entry.type === "message") {
			const message = entry.message ?? {};
			const parts = messageParts(message);
			const tools = parts.filter((part) => part.type === "toolCall").map((part) => part.name);

			const text = parts
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join(" ")
				.slice(0, 200);

			const tool = message.toolName ? ` ${message.toolName}` : "";
			const calls = tools.length ? ` calls ${tools.join(",")}` : "";

			return `#${index} message ${message.role}${tool}${calls}${text ? `: ${JSON.stringify(text)}` : ""}`;
		}

		if (entry.type === "custom_message")
			return `#${index} custom_message ${entry.customType} details=${JSON.stringify(entry.details)}`;

		return `#${index} ${entry.type}`;
	});
}

function toolCalls(entries) {
	return entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.flatMap((entry) => messageParts(entry.message))
		.filter((part) => part.type === "toolCall");
}

export function toolCallNames(entries) {
	return toolCalls(entries).map((call) => call.name);
}

/** The tool result entries of one tool, with their index in the session. */
export function toolResults(entries, toolName) {
	return entries
		.map((entry, index) => ({ entry, index }))
		.filter(
			({ entry }) =>
				entry.type === "message" && entry.message?.role === "toolResult" && entry.message.toolName === toolName,
		);
}

export function resultText(message) {
	return messageParts(message)
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

export function envelopeEntries(entries) {
	return entries.filter((entry) => entry.type === "custom_message" && entry.customType === SUBAGENT_MESSAGE);
}

/** The index of the envelope whose `details.letterId` is this letter id, or -1. */
export function envelopeIndex(entries, letterId) {
	return entries.findIndex(
		(entry) =>
			entry.type === "custom_message" && entry.customType === SUBAGENT_MESSAGE && entry.details?.letterId === letterId,
	);
}

export function isFinalAnswer(entry) {
	return (
		entry.type === "message" &&
		entry.message?.role === "assistant" &&
		entry.message.stopReason === "stop" &&
		!messageParts(entry.message).some((part) => part.type === "toolCall")
	);
}

export function lastAssistantText(entries) {
	const last = entries.findLast((entry) => entry.type === "message" && entry.message?.role === "assistant");

	return last ? resultText(last.message) : "";
}

/** The calls of `toolName` per assistant message that made more than one: the batches. */
export function batchedCalls(entries, toolName) {
	return entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.map((entry) => messageParts(entry.message).filter((part) => part.type === "toolCall" && part.name === toolName))
		.filter((calls) => calls.length > 1);
}

/** The `subagent` result details of every child a session launched, batched or not. */
export function launchedChildren(entries) {
	return toolResults(entries, "subagent").flatMap(({ entry }) => {
		const details = entry.message.details ?? {};

		return details.status === "batch" && Array.isArray(details.children) ? details.children : [details];
	});
}

/**
 * `duplicate` (the parent did the child's work), `auxiliary` (the child worked
 * outside its scenario) or `clean_yield`, per scripts/AGENTS.md; the reference
 * is classifyOutcome in test-e2e-live-builtin-tools.mjs. Coordination tools
 * (launch, wait, message, status) are not the child's work. `childTools` comes
 * from `childToolNames`, so a call made through codemode counts as itself.
 */
export function classifyPair(parentEntries, childTools, allowedChildTools) {
	const parentTools = toolCallNames(parentEntries).filter((name) => !COORDINATION_TOOLS.has(name));

	if (parentTools.length > 0) return { kind: "duplicate", detail: `parent called ${parentTools.join(", ")}` };
	const extra = childTools.filter((name) => !allowedChildTools.includes(name));

	if (extra.length > 0) return { kind: "auxiliary", detail: `child called ${extra.join(", ")}` };

	return { kind: "clean_yield", detail: "" };
}

/** Classify a child whose parent is the harness: only the child side can be checked. */
export function classifyHarnessChild(childTools, allowedChildTools) {
	const outcome = classifyPair([], childTools, allowedChildTools);

	return { ...outcome, detail: [outcome.detail, "parent is the harness"].filter(Boolean).join("; ") };
}

/**
 * The tools one agent's processes called, from the fixture log: a call nested
 * inside a codemode script counts as its own tool, and a codemode call counts
 * only when it ran no tool (a script that did work by itself).
 */
export function childToolNames(dir, agent) {
	const starts = readAgentEvents(dir, agent).filter((event) => event.event === "tool-start");
	const parents = new Set(starts.map((event) => event.parentToolCallId).filter(Boolean));

	return starts
		.filter((event) => event.tool !== "codemode" || !parents.has(event.toolCallId))
		.map((event) => event.tool);
}

/**
 * Whether the receipt of a note to a held child names the open outer tool with
 * an age: `hold_step`, or the codemode script that called it (ADR 0006: nested
 * calls are part of the outer call). A nested call id is `<parent id>/<n>`.
 */
export function namesHoldingTool(receiptText, label, hold) {
	const outer = hold?.toolCallId?.includes("/") ? "codemode" : "hold_step";
	const prefix = `Accepted by ${label} (running ${outer} for `;

	return receiptText?.startsWith(prefix) === true && /^\d+s\)/.test(receiptText.slice(prefix.length));
}

/** The index of the tool result that ended the hold (`hold_step`'s own, or the codemode result around it). */
export function holdResultIndex(entries, dir, agent) {
	const end = readAgentEvents(dir, agent).find((event) => event.event === "hold-end");

	return end === undefined
		? -1
		: entries.findIndex((entry) => entry.message?.role === "toolResult" && Date.parse(entry.timestamp) >= end.at);
}

/** The top-level session: the session file whose first prompt carries `token` and that is no child's. */
export function findTopSession(files, token, childFiles) {
	const children = new Set(childFiles.filter(Boolean).map((file) => resolve(file)));

	for (const file of files) {
		if (children.has(resolve(file))) continue;
		const entries = parseJsonl(file);
		const prompt = entries.find((entry) => entry.type === "message" && entry.message?.role === "user");

		if (prompt && resultText(prompt.message).includes(token)) return { file, entries };
	}

	return { file: undefined, entries: [] };
}

function letterFiles(folder) {
	return existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".json")) : [];
}

/** An inbox folder: whether it exists, its pending letter files, its claimed letter files. */
export function inboxState(inbox) {
	return { exists: existsSync(inbox), pending: letterFiles(inbox), claimed: letterFiles(join(inbox, "claimed")) };
}

/** Copy a scenario's evidence into `$PI_SUBAGENT_LIVE_EVIDENCE_DIR/<label>/`: sessions, fixture markers, summary. */
export function saveEvidence(label, summary, sessions, markersDir) {
	const root = process.env[EVIDENCE_ENV];

	if (!root) return undefined;
	const target = join(root, label);

	mkdirSync(join(target, "sessions"), { recursive: true });

	for (const [role, file] of Object.entries(sessions)) {
		if (file && existsSync(file)) copyFileSync(file, join(target, "sessions", `${role}--${basename(file)}`));
	}

	if (markersDir && existsSync(markersDir)) cpSync(markersDir, join(target, "markers"), { recursive: true });
	writeFileSync(join(target, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");

	return target;
}
