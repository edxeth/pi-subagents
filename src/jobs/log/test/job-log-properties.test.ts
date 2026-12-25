import {
	appendFileSync,
	closeSync,
	fstatSync,
	openSync,
	renameSync,
	truncateSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import * as fc from "fast-check";
import type { ChildJob } from "../../../child-state/child-state-sidecar.ts";
import { cutLog, readLogEnd } from "../background-job-log.ts";
import { openJobPage } from "../child-job-open.ts";
import { decodeCursor } from "../../../text/history-cursor.ts";
import { type LogPosition, renderLog } from "../job-log-pages.ts";
import { decodeBytes } from "../job-log-text.ts";
import { escapeControl } from "../../../text/document-pages.ts";
import { assert, createTestDir, describe, it } from "../../../../test/support/index.ts";
import { writeChildJobLog } from "../../../../test/support/observation-sessions.ts";

let sessions = 0;

function freshSession() {
	sessions++;

	return `/tmp/sessions/2026-11-29T10-00-00-000Z_evolving-${sessions}.jsonl`;
}

async function page(sessionFile: string, logPath: string, cursor?: string) {
	const job = { id: "j-3f2a", command: "make", state: "running", startedAt: 0, logPath } satisfies ChildJob;

	return openJobPage(
		{ who: "abc", label: "builder [abc]", name: "builder", sessionFile, jobs: [job], now: 0 },
		{ number: job.id, cursor: cursor === undefined ? undefined : decodeCursor(cursor), pattern: undefined, context: 0 },
		4096,
		{},
	);
}

const logLine = fc.stringMatching(/^[a-z0-9 ]{20,60}$/).map((line) => `${line}\n`);

const logText = fc.array(logLine, { minLength: 200, maxLength: 400 }).map((lines) => lines.join(""));

type Change =
	| { kind: "append"; text: string }
	| { kind: "cut" }
	| { kind: "replace"; text: string }
	| { kind: "rewrite"; text: string };

const change = fc.oneof(
	fc.record({ kind: fc.constant("append" as const), text: logText }),
	fc.constant({ kind: "cut" as const }),
	fc.record({ kind: fc.constant("replace" as const), text: logText }),
	fc.record({ kind: fc.constant("rewrite" as const), text: logText }),
) satisfies fc.Arbitrary<Change>;

function apply(path: string, applied: Change, cuts: number) {
	if (applied.kind === "append") appendFileSync(path, applied.text);
	else if (applied.kind === "cut") cutLog(path, 64 * 1024 * 1024, cuts);
	else if (applied.kind === "rewrite") writeFileSync(path, applied.text);
	else {
		writeFileSync(`${path}.new`, applied.text);
		renameSync(`${path}.new`, path);
	}
}

function logEndText(path: string, log: Buffer, bound: number, ended: boolean) {
	writeFileSync(path, log);

	return readLogEnd(path, bound, ended)?.text ?? "";
}

void describe("job log invariants under an evolving log (job review F6, F10)", () => {
	void it("a cursor survives append-only growth and is refused after a cut, a replacement or a rewrite before it (F6)", async () => {
		await fc.assert(
			fc.asyncProperty(logText, fc.array(change, { minLength: 1, maxLength: 4 }), async (initial, changes) => {
				const session = freshSession();
				const path = writeChildJobLog(session, "j-3f2a", initial);
				const first = await page(session, path);

				assert.equal(first.kind, "ok");
				const cursor = first.kind === "ok" ? first.next : undefined;

				assert.ok(cursor, "a log of 200 lines or more has a second page");
				const offset = decodeCursor(cursor)?.log?.offset ?? 0;
				let prefix = initial.slice(0, offset);
				let kept = true;
				let cuts = 0;

				for (const applied of changes) {
					if (applied.kind === "cut") cuts++;
					apply(path, applied, cuts);

					if (applied.kind === "cut" || applied.kind === "replace") kept = false;
					else if (applied.kind === "rewrite") {
						kept &&= applied.text.slice(0, offset) === prefix;
						prefix = applied.text.slice(0, offset);
					}
				}

				const resumed = await page(session, path, cursor);
				const grewOnly = fstatSize(path) >= Buffer.byteLength(initial);
				kept &&= grewOnly;

				if (kept) assert.equal(resumed.kind, "ok", "growth that keeps the bytes before the cursor keeps the cursor");
				else {
					assert.equal(resumed.kind, "error");
					assert.match(
						resumed.kind === "error" ? resumed.message : "",
						/changed since that cursor was given.*start over with subagent_status\(\{ who: "abc", open: "j-3f2a" \}\)/,
					);
				}
			}),
			{ numRuns: 40 },
		);
	});

	void it("a cut or a replacement always invalidates a cursor (F6)", async () => {
		await fc.assert(
			fc.asyncProperty(logText, logText, fc.boolean(), async (initial, later, replace) => {
				const session = freshSession();
				const path = writeChildJobLog(session, "j-3f2a", initial);
				const first = await page(session, path);
				const cursor = first.kind === "ok" ? first.next : undefined;

				apply(path, replace ? { kind: "replace", text: initial } : { kind: "cut" }, 1);
				appendFileSync(path, later);
				assert.equal((await page(session, path, cursor)).kind, "error");
			}),
			{ numRuns: 30 },
		);
	});

	void it("a rewrite of the log's first bytes refuses a cursor far past them (closure F6)", async () => {
		const session = freshSession();

		const lines = Array.from(
			{ length: 5000 },
			(_, line) => `line-${String(line).padStart(5, "0")} abcdefghijklmnopqrstuvwxyz\n`,
		);

		const path = writeChildJobLog(session, "j-3f2a", lines.join(""));
		let cursor: string | undefined;

		for (let pages = 0; pages < 10 && (decodeCursor(cursor ?? "")?.log?.offset ?? 0) <= 8192; pages++) {
			// oxlint-disable-next-line no-await-in-loop -- each page continues from the cursor of the one before
			const shown = await page(session, path, cursor);
			cursor = shown.kind === "ok" ? shown.next : undefined;
		}

		assert.ok(cursor && (decodeCursor(cursor)?.log?.offset ?? 0) > 8192, "the cursor is past the 4 KiB before it");
		const fd = openSync(path, "r+");
		writeSync(fd, "X", 0);
		closeSync(fd);
		assert.equal((await page(session, path, cursor)).kind, "error");
	});

	void it("a log that shrank since the cursor was given refuses it, even with the bytes before it kept (closure F6)", async () => {
		const session = freshSession();
		const text = Array.from({ length: 400 }, (_, line) => `line ${line} of the log, long enough\n`).join("");
		const path = writeChildJobLog(session, "j-3f2a", text);
		const first = await page(session, path);
		const cursor = first.kind === "ok" ? first.next : undefined;
		const offset = decodeCursor(cursor ?? "")?.log?.offset ?? 0;

		assert.ok(cursor && offset < text.length - 10);
		truncateSync(path, text.length - 10);
		assert.equal((await page(session, path, cursor)).kind, "error");
	});

	void it("an ended job's tail decodes its last incomplete character; a running job's waits for the rest (closure F10)", () => {
		const path = join(createTestDir(), "j-3f2a.log");

		assert.equal(logEndText(path, Buffer.from([0x41, 0xe2]), 2048, true), "A\ufffd");
		assert.equal(logEndText(path, Buffer.from([0x41, 0xe2]), 2048, false), "A");
	});

	void it("the recorded tail is the end of the decoded log, valid UTF-8 within its byte bound, for any bytes and cut point (F10)", () => {
		const path = join(createTestDir(), "j-3f2a.log");

		fc.assert(
			fc.property(
				fc.uint8Array({ maxLength: 6000, size: "max" }),
				fc.integer({ min: 8, max: 3000 }),
				fc.boolean(),
				(bytes, bound, ended) => {
					const all = Buffer.from(bytes);
					const start = Math.max(0, all.length - bound);
					const tail = logEndText(path, all, bound, ended);
					const oracleDecode = (part: Buffer) => new TextDecoder().decode(part, { stream: !ended });
					const whole = oracleDecode(all);
					const fromCut = oracleDecode(all.subarray(start));

					assert.ok(Buffer.byteLength(tail) <= bound, `${Buffer.byteLength(tail)} > ${bound}`);
					assert.equal(Buffer.from(tail).toString("utf8"), tail, "no lone surrogate");

					if (start === 0 && Buffer.byteLength(whole) <= bound) {
						assert.equal(tail, whole, "a tail that fits is the whole decoded log");

						return;
					}

					assert.ok(tail.startsWith("…"), "a dropped start is marked");
					const kept = tail.slice(1);

					assert.ok(whole.endsWith(kept), "the kept text is the end of the decoded log");
					const skippedContinuations = 9;
					const least = Math.min(Buffer.byteLength(fromCut) - skippedContinuations, bound - Buffer.byteLength("…") - 3);

					assert.ok(
						Buffer.byteLength(kept) >= least,
						`kept ${Buffer.byteLength(kept)} bytes, at least ${least} expected`,
					);
				},
			),
			// WARNING: shrinking a failure over arrays of thousands of bytes takes minutes; the limit ends it with the counterexample so far.
			{ numRuns: 500, interruptAfterTimeLimit: 10_000 },
		);
	});

	void it("a valid UTF-8 log keeps the end of its text exactly (F10)", () => {
		const path = join(createTestDir(), "j-3f2a.log");

		fc.assert(
			fc.property(
				fc.string({ unit: "grapheme", maxLength: 2000 }),
				fc.integer({ min: 8, max: 2048 }),
				(text, bound) => {
					const tail = logEndText(path, Buffer.from(text), bound, true);

					assert.ok(Buffer.byteLength(tail) <= bound);
					assert.ok(text.endsWith(tail.startsWith("…") && Buffer.byteLength(text) > bound ? tail.slice(1) : tail));
				},
			),
			{ numRuns: 300 },
		);
	});
});

function fstatSize(path: string) {
	const fd = openSync(path, "r");

	try {
		return fstatSync(fd).size;
	} finally {
		closeSync(fd);
	}
}

function openRaw(bytes: Buffer) {
	const path = join(createTestDir(), "job.log");
	writeFileSync(path, bytes);
	const fd = openSync(path, "r");
	const stats = fstatSync(fd);

	return { fd, size: stats.size, ino: stats.ino };
}

function pagedLines(bytes: Buffer, budget: number) {
	const log = openRaw(bytes);
	const lines: string[] = [];
	let current = "";
	let start: LogPosition | undefined = { offset: 0, line: 0, mid: false };

	try {
		for (let pages = 0; start; pages++) {
			assert.ok(pages <= bytes.length + 1, "every page moves on");
			const rendered = renderLog(log, start, budget);
			const rows = rendered.rows.map((row) => row.text);

			assert.ok(rendered.next === undefined || rendered.next.offset > start.offset, "a page moves on");

			for (const [index, row] of rows.entries()) {
				const midStart = index === 0 && start.mid;
				const cutEnd = index === rows.length - 1 && rendered.next?.mid === true;
				current += row.slice(midStart ? 1 : 0, cutEnd ? -1 : undefined);

				if (!cutEnd) {
					lines.push(current);
					current = "";
				}
			}

			start = rendered.next;
		}
	} finally {
		closeSync(log.fd);
	}

	if (current !== "") lines.push(current);

	return lines;
}

function unpagedLines(bytes: Buffer) {
	const parts: string[] = [];
	let from = 0;

	for (let newline = bytes.indexOf(0x0a); newline !== -1; newline = bytes.indexOf(0x0a, from)) {
		parts.push(escapeControl(decodeBytes(bytes.subarray(from, newline)).text));
		from = newline + 1;
	}

	if (from < bytes.length) parts.push(escapeControl(decodeBytes(bytes.subarray(from)).text));

	return parts;
}

void describe("job log pages keep every byte across page boundaries (closure F18)", () => {
	void it("1000 stray continuation bytes read as 1000 replacement characters over 80-byte pages", () => {
		assert.equal(pagedLines(Buffer.alloc(1000, 0x80), 80).join("").split("\ufffd").length - 1, 1000);
	});

	void it("paging any bytes shows each line as decoding it whole does", () => {
		const byte = fc.oneof(
			{ arbitrary: fc.integer({ min: 0, max: 255 }), weight: 6 },
			{ arbitrary: fc.integer({ min: 0x80, max: 0xbf }), weight: 3 },
			{ arbitrary: fc.constant(0x0a), weight: 1 },
			{ arbitrary: fc.constant(0x41), weight: 30 },
		);

		fc.assert(
			fc.property(
				fc.array(byte, { minLength: 50, maxLength: 600 }),
				fc.integer({ min: 30, max: 200 }),
				(values, budget) => {
					const bytes = Buffer.from(values);

					assert.deepEqual(pagedLines(bytes, budget), unpagedLines(bytes));
				},
			),
			{ numRuns: 300 },
		);
	});
});
