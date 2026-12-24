#!/usr/bin/env node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runningIds } from "../src/observe/history/child-history-entries.ts";
import { listPage } from "../src/observe/history/child-history-list.ts";
import { openPage } from "../src/observe/history/child-history-open.ts";
import { formatSummary } from "../src/observe/child-observation.ts";
import { parseSteps } from "../src/observe/history/step-range.ts";
import { compileSearch } from "../src/observe/history/search-pattern.ts";
import { activeBranchLines, readHistoryIndex } from "../src/observe/history/session-history-index.ts";

const LARGE_EVERY = 200;
const TARGET_BYTES = Number(process.env.BENCH_SESSION_MB ?? 50) * 1024 * 1024;
const dir = mkdtempSync(join(tmpdir(), "bench-observation-"));
const file = join(dir, "child.jsonl");

const lines = [
	JSON.stringify({ type: "session", version: 3, id: "s", timestamp: new Date(0).toISOString(), cwd: "/w" }),
];

let size = 0;
let parent = null;
let lineCount = 0;
let calls = 0;
let largeOutputs = 0;

function push(entry) {
	const id = `e${lineCount++}`;
	const line = JSON.stringify({ ...entry, id, parentId: parent, timestamp: new Date(lineCount * 1000).toISOString() });
	lines.push(line);
	size += line.length + 1;
	parent = id;
}

while (size < TARGET_BYTES) {
	calls++;
	const n = calls;
	const call = `call-${n}`;
	push({
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: `step ${n}` },
				{ type: "toolCall", id: call, name: "bash", arguments: { command: `npm test -- ${n}` } },
			],
			stopReason: "toolUse",
		},
	});
	const big = n % LARGE_EVERY === 0;

	if (big) largeOutputs++;

	const text = big
		? "x".repeat(2_000_000)
		: Array.from({ length: 40 }, (_, row) => `row ${row} of output ${n}`).join("\n");

	push({
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: call,
			toolName: "bash",
			content: [{ type: "text", text }],
			isError: false,
			durationMs: 12,
		},
	});
}

writeFileSync(file, `${lines.join("\n")}\n`);

if (largeOutputs !== Math.floor(calls / LARGE_EVERY) || largeOutputs === 0) {
	throw new Error(`fixture: ${largeOutputs} outputs of 2 MB in ${calls} calls, expected every ${LARGE_EVERY}th`);
}

console.log(`fixture: ${calls} calls, ${largeOutputs} outputs of 2 MB (every ${LARGE_EVERY}th)`);

function lagProbe() {
	let last = performance.now();
	let longest = 0;

	const timer = setInterval(() => {
		const now = performance.now();
		longest = Math.max(longest, now - last);
		last = now;
	}, 1);

	return () => {
		clearInterval(timer);

		return Math.max(longest, performance.now() - last);
	};
}

async function time(label, run) {
	const stop = lagProbe();
	const started = performance.now();
	const result = await run();
	const wall = performance.now() - started;
	console.log(`${label}: ${wall.toFixed(1)} ms, longest synchronous stretch ${stop().toFixed(1)} ms`);

	return result;
}

const cold = await time(`cold index build (${(size / 1024 / 1024).toFixed(1)} MB, ${lines.length} lines)`, () =>
	readHistoryIndex(file),
);

const child = { id: "a1b2", name: "bench", agent: "w", mode: "background", startTime: 0, sessionFile: file };

const state = {
	pid: process.pid,
	generation: "1",
	state: "tools",
	since: 0,
	updatedAt: Date.now(),
	lastActivityAt: 0,
	turns: 1,
	toolCalls: 1,
	nestedToolCalls: 0,
	runningTools: [],
	recentToolCalls: [],
	outputLines: [],
	transcript: true,
};

const clock = { now: Date.now(), isProcessAlive: () => true };

await time("warm summary (state file + index)", () =>
	formatSummary(child, { kind: "ok", raw: "", state }, clock, readHistoryIndex(file)),
);

const scope = () => ({
	index: cold.index,
	active: activeBranchLines(cold.index, undefined),
	running: runningIds(state),
	who: "a1b2",
	label: "bench",
});

await time("warm list -20", () => listPage(scope(), { range: parseSteps("-20"), pattern: undefined }, 48_000));

const large = cold.index.entries.find(
	(entry) => entry.kind === "tool" && (entry.result?.outputBytes ?? 0) >= 2_000_000,
);

if (!large) throw new Error("fixture: no indexed result of 2 MB");

const opened = await time(`open step ${large.number} (head and tail of a 2 MB output)`, () =>
	openPage(scope(), { number: large.number, cursor: undefined, pattern: undefined, context: 0 }, 48_000),
);

if (opened.kind !== "ok" || !/ 1\.9 MB|2\.0 MB/.test(opened.page.lines[0]))
	throw new Error("the opened step is not the large output");

await time("open again (cached document)", () =>
	openPage(scope(), { number: large.number, cursor: undefined, pattern: undefined, context: 0 }, 48_000),
);

await time("search inside the 2 MB output (open with search)", () =>
	openPage(
		scope(),
		{ number: large.number, cursor: undefined, pattern: compileSearch("xy").pattern, context: 0 },
		16_000,
	),
);

const pattern = compileSearch("output 12345\\b");

if (pattern.kind !== "ok") throw new Error(pattern.message);

const first = await time("search page, cold documents", () =>
	listPage(scope(), { range: undefined, pattern: pattern.pattern }, 48_000),
);

console.log(`  continues with: ${first.more ?? "(done)"}`);

let more = first.more;

for (let page = 2; page <= 4 && more !== undefined; page++) {
	// oxlint-disable-next-line no-await-in-loop -- each page continues where the previous one stopped
	const next = await time(`search page ${page} (steps "${more}")`, () =>
		listPage(scope(), { range: parseSteps(more), pattern: pattern.pattern }, 48_000),
	);

	more = next.more;
}

await time("search page 1 again (cached documents)", () =>
	listPage(scope(), { range: undefined, pattern: pattern.pattern }, 48_000),
);

rmSync(dir, { recursive: true, force: true });
