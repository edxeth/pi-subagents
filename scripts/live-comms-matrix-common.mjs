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
import { setTimeout as delay } from "node:timers/promises";

const repoRoot = resolve(import.meta.dirname, "..");

export const extensionSource = join(repoRoot, "src", "index.ts");

export const childExtensionSource = join(repoRoot, "src", "tools", "subagent-done.ts");

export const SUBAGENT_MESSAGE = "subagent_message";

export const EVIDENCE_ENV = "PI_SUBAGENT_LIVE_EVIDENCE_DIR";

export const AWAITED_RECEIPT_PREFIX =
	"Accepted by parent (waiting for your result; your parent reads this after you finish)";

const HOLD_LIMIT_MS = 150_000;

const RELOAD_HOLD_LIMIT_MS = 15_000;

const POLL_MS = 200;

const COORDINATION_TOOLS = new Set(["subagent", "subagent_resume", SUBAGENT_MESSAGE, "subagent_status"]);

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

export function prepareMatrixRoot(ctx) {
	symlinkSync(repoRoot, join(ctx.extensionsDir, "pi-subagents"), "dir");
	const fixture = join(ctx.extensionsDir, "comms-matrix-fixture.ts");
	writeFileSync(fixture, FIXTURE_SOURCE, "utf8");

	return fixture;
}

export function agentFrontmatter(ctx, name, description, extra = {}) {
	const { model, thinking } = splitLiveTestModel(ctx.model);

	return { name, description, model, thinking, mode: "background", "auto-exit": "true", ...extra };
}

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

export async function waitForExit(run, limitMs = LIVE_PI_RUN_TIMEOUT_MS) {
	const deadline = run.startedAt + limitMs;

	while (!run.exit) {
		if (Date.now() > deadline) {
			run.killedBy = `run limit ${limitMs} ms`;
			killGroup(run.child.pid);
			break;
		}

		// oxlint-disable-next-line no-await-in-loop -- Polling is sequential by nature
		await delay(POLL_MS);
	}

	return run.exited;
}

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

function readAllSessionMarkers(dir) {
	return markerFiles(dir, ".session.json").map((name) => readJsonFile(join(dir, name)));
}

export function readSessionMarkers(dir, agent) {
	return readAllSessionMarkers(dir)
		.filter((marker) => marker.agent === agent)
		.toSorted((a, b) => a.pid - b.pid);
}

export function readAgentEvents(dir, agent) {
	return markerFiles(dir, ".events.jsonl")
		.filter((name) => name.startsWith(`${agent}.`))
		.flatMap((name) =>
			parseJsonl(join(dir, name)).map((event) => Object.assign(event, { pid: Number(name.split(".").at(-3)) })),
		)
		.toSorted((a, b) => a.at - b.at);
}

export function readActiveTools(dir, agent, pid) {
	const prefix = pid === undefined ? `${agent}.` : `${agent}.${pid}.`;
	const name = markerFiles(dir, ".tools.json").find((file) => file.startsWith(prefix));

	return name ? readJsonFile(join(dir, name)) : undefined;
}

export async function waitUntil(step, run, timeoutMs) {
	const deadline = Date.now() + timeoutMs;

	while (Date.now() < deadline) {
		const value = step();

		if (value !== undefined) return value;

		if (run?.exit) return step();
		// oxlint-disable-next-line no-await-in-loop -- Polling is sequential by nature
		await delay(POLL_MS);
	}

	return undefined;
}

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

export function releaseHold(dir, agent, index) {
	writeFileSync(join(dir, `${agent}.release-${index}`), String(Date.now()));
}

export function holdReload(dir, agent) {
	writeFileSync(join(dir, `${agent}.hold-reload`), String(Date.now()));
}

export function releaseReload(dir, agent) {
	writeFileSync(join(dir, `${agent}.release-reload`), String(Date.now()));
}

export function releaseAll(dir) {
	writeFileSync(join(dir, "release-all"), String(Date.now()));
}

export function parentSender(parentInbox, cwd) {
	return { inbox: parentInbox, name: "root", agent: "", cwd };
}

export function note(body) {
	return { kind: "note", body, replyTo: undefined };
}

function showDetail(detail) {
	return String(detail) === detail ? detail : JSON.stringify(detail);
}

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
	return Array.isArray(message?.content)
		? message.content
		: [{ type: "text", text: readJsonString(message?.content) ?? "" }];
}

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

export function batchedCalls(entries, toolName) {
	return entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.map((entry) => messageParts(entry.message).filter((part) => part.type === "toolCall" && part.name === toolName))
		.filter((calls) => calls.length > 1);
}

export function launchedChildren(entries) {
	return toolResults(entries, "subagent").flatMap(({ entry }) => {
		const details = entry.message.details ?? {};

		return details.status === "batch" && Array.isArray(details.children) ? details.children : [details];
	});
}

export function classifyPair(parentEntries, childTools, allowedChildTools) {
	const parentTools = toolCallNames(parentEntries).filter((name) => !COORDINATION_TOOLS.has(name));

	if (parentTools.length > 0) return { kind: "duplicate", detail: `parent called ${parentTools.join(", ")}` };
	const extra = childTools.filter((name) => !allowedChildTools.includes(name));

	if (extra.length > 0) return { kind: "auxiliary", detail: `child called ${extra.join(", ")}` };

	return { kind: "clean_yield", detail: "" };
}

export function classifyHarnessChild(childTools, allowedChildTools) {
	const outcome = classifyPair([], childTools, allowedChildTools);

	return { ...outcome, detail: [outcome.detail, "parent is the harness"].filter(Boolean).join("; ") };
}

export function childToolNames(dir, agent) {
	const starts = readAgentEvents(dir, agent).filter((event) => event.event === "tool-start");
	const parents = new Set(starts.map((event) => event.parentToolCallId).filter(Boolean));

	return starts
		.filter((event) => event.tool !== "codemode" || !parents.has(event.toolCallId))
		.map((event) => event.tool);
}

export function namesHoldingTool(receiptText, label, hold) {
	const outer = hold?.toolCallId?.includes("/") ? "codemode" : "hold_step";
	const prefix = `Accepted by ${label} (running ${outer} for `;

	return receiptText?.startsWith(prefix) === true && /^\d+s\)/.test(receiptText.slice(prefix.length));
}

export function holdResultIndex(entries, dir, agent) {
	const end = readAgentEvents(dir, agent).find((event) => event.event === "hold-end");

	return end === undefined
		? -1
		: entries.findIndex((entry) => entry.message?.role === "toolResult" && Date.parse(entry.timestamp) >= end.at);
}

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

export function inboxState(inbox) {
	return { exists: existsSync(inbox), pending: letterFiles(inbox), claimed: letterFiles(join(inbox, "claimed")) };
}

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
