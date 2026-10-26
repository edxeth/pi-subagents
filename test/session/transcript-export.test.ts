import { existsSync, readFileSync, statSync } from "node:fs";
import { TRANSCRIPT_EXPORTS_MAX_BYTES } from "../../src/runtime/transcript-export-lifetime.ts";
import { isJsonObject, type JsonObject, parseJson, readJsonString } from "../../src/session/session-json.ts";
import {
	TOOL_RESULT_CAP_BYTES,
	type TranscriptExportSource,
	writeTranscriptExport,
} from "../../src/session/transcript-export.ts";
import { assert, createTestDir, describe, it, join } from "../support/index.ts";
import {
	OBSERVATION_T0,
	ObservationSession,
	textBlock,
	thinkingBlock,
	toolCallBlock,
} from "../support/observation-sessions.ts";

/** The export's lines as parsed JSON: the header first, then the records. */
interface ExportFile {
	header: JsonObject;
	records: JsonObject[];
	text: string;
}

function readExport(path: string): ExportFile {
	const text = readFileSync(path, "utf8");
	const lines = text.split("\n").filter((line) => line !== "");

	const parsed = lines.map((line) => {
		const value = parseJson(line);

		if (!isJsonObject(value)) throw new Error(`export line is not a JSON object: ${line}`);

		return value;
	});

	return { header: parsed[0], records: parsed.slice(1), text };
}

/** A JSON object field of a parsed export line. */
function objectField(record: JsonObject | undefined, name: string): JsonObject {
	const value = record?.[name];

	if (!isJsonObject(value)) throw new Error(`${name} is not a JSON object`);

	return value;
}

function exportOf(session: ObservationSession, options: Partial<TranscriptExportSource> = {}) {
	const dir = createTestDir();
	const sessionFile = join(dir, "child.jsonl");
	session.write(sessionFile);
	const path = join(dir, "exports", "observer", "child-export.jsonl");

	const result = writeTranscriptExport(
		{ sessionFile, child: { id: "a1b2", name: "auth-scout", agent: "scout" }, ...options },
		path,
		OBSERVATION_T0 + 120_000,
		TRANSCRIPT_EXPORTS_MAX_BYTES,
	);

	return { result, path, sessionFile };
}

/** The record fields a test compares: everything except the entry time and id. */
function stepOf(record: JsonObject): JsonObject {
	const { at: _at, entry: _entry, ...rest } = record;

	return rest;
}

void describe("transcript export file", () => {
	void it("keeps the conversation and drops thinking blocks and system material", () => {
		const session = new ObservationSession();
		session.system();
		session.user("Find the auth bug.");
		session.assistant(
			[
				thinkingBlock("SECRET THOUGHT about the plan"),
				textBlock("Looking at the login code."),
				toolCallBlock("call-1", "read", { path: "src/login.ts" }),
			],
			{ provider: "zai", model: "glm-5.3", stopReason: "toolUse" },
		);
		session.toolResult("call-1", "read", "export function login() {}");

		const kept = session.append({
			type: "custom_message",
			customType: "subagent_message",
			content: "Check the token refresh too.",
			display: true,
		});

		session.append({
			type: "compaction",
			summary: "Read the login code.",
			firstKeptEntryId: kept,
			tokensBefore: 50_000,
			systemMessage: { role: "system", content: "COMPACTED SYSTEM PROMPT", timestamp: 1 },
		});
		session.append({ type: "custom", customType: "extension-state", data: { secret: "EXTENSION STATE" } });
		session.assistant([thinkingBlock("SECOND THOUGHT"), textBlock("The refresh token is never rotated.")], {
			provider: "zai",
			model: "glm-5.3",
		});

		const { result, path } = exportOf(session);

		assert.equal(result.kind, "ok");
		const file = readExport(path);
		assert.deepEqual(file.records.map(stepOf), [
			{ kind: "user", text: "Find the auth bug." },
			{ kind: "assistant", text: "Looking at the login code.", model: "zai/glm-5.3", stop: "toolUse" },
			{ kind: "tool_call", call: "call-1", tool: "read", args: { path: "src/login.ts" } },
			{
				kind: "tool_result",
				call: "call-1",
				tool: "read",
				error: false,
				bytes: 26,
				text: "export function login() {}",
			},
			{ kind: "message", type: "subagent_message", text: "Check the token refresh too." },
			{ kind: "compaction", summary: "Read the login code.", tokensBefore: 50_000 },
			{ kind: "assistant", text: "The refresh token is never rotated.", model: "zai/glm-5.3", stop: "stop" },
		]);
		assert.doesNotMatch(file.text, /THOUGHT|SYSTEM PROMPT|EXTENSION STATE|"thinking"|"role":"system"/);
		assert.equal(file.header.kind, "export");
		assert.equal(file.header.records, 7);
		assert.deepEqual(file.header.dropped, {
			thinkingBlocks: 2,
			systemMessages: 2,
			offBranchEntries: 0,
			otherEntries: 1,
		});
	});

	void it("follows the active branch only", () => {
		const session = new ObservationSession();
		session.user("Try approach A.");
		const fork = session.assistant([textBlock("Starting.")]);
		session.user("ABANDONED branch prompt");
		session.assistant([textBlock("ABANDONED branch reply")]);
		session.moveLeaf(fork);
		session.user("Try approach B instead.");

		const { path } = exportOf(session);
		const file = readExport(path);

		assert.deepEqual(
			file.records.map((record) => record.text),
			["Try approach A.", "Starting.", "Try approach B instead."],
		);
		assert.doesNotMatch(file.text, /ABANDONED/);
		assert.equal(objectField(file.header, "dropped").offBranchEntries, 2);
	});

	void it("follows an operator's branch move that no new entry shows yet", () => {
		const session = new ObservationSession();
		session.user("First prompt.");
		const moved = session.assistant([textBlock("First reply.")]);
		session.user("LATER prompt");
		session.assistant([textBlock("LATER reply")]);

		const { path } = exportOf(session, { branchMove: { leafId: moved, at: session.clock + 1000 } });

		assert.deepEqual(
			readExport(path).records.map((record) => record.text),
			["First prompt.", "First reply."],
		);
	});

	void it("cuts a tool result over the cap to its head and tail, with a marker", () => {
		const session = new ObservationSession();
		session.assistant([toolCallBlock("call-big", "bash", { command: "npm test" })]);
		const output = `HEAD${"a".repeat(3000)}MIDDLE${"b".repeat(3000)}TAIL`;
		session.toolResult("call-big", "bash", output, true);
		session.assistant([toolCallBlock("call-small", "bash", { command: "ls" })]);
		session.toolResult("call-small", "bash", "x".repeat(TOOL_RESULT_CAP_BYTES));

		const { path } = exportOf(session);
		const file = readExport(path);
		const [big, small] = file.records.filter((record) => record.kind === "tool_result");
		const half = TOOL_RESULT_CAP_BYTES / 2;
		const cut = output.length - TOOL_RESULT_CAP_BYTES;

		assert.equal(TOOL_RESULT_CAP_BYTES, 4096);
		assert.equal(big.error, true);
		assert.equal(big.bytes, output.length);
		assert.equal(big.capped, true);
		const text = readJsonString(big.text) ?? "";

		assert.equal(
			text,
			`${output.slice(0, half)}\n[… ${cut} bytes cut by the transcript export …]\n${output.slice(-half)}`,
		);
		assert.match(text, /^HEAD/);
		assert.match(text, /TAIL$/);
		assert.doesNotMatch(text, /MIDDLE/);
		assert.equal(small.text, "x".repeat(TOOL_RESULT_CAP_BYTES), "a result at the cap is kept whole");
		assert.equal(small.capped, undefined);
		assert.equal(file.header.cappedToolResults, 1);
		assert.equal(file.header.toolResultCapBytes, TOOL_RESULT_CAP_BYTES);
	});

	void it("never splits a multi-byte character where it cuts", () => {
		// Every alignment of 2-, 3- and 4-byte characters against the cut points.
		for (const char of ["é", "€", "😀"]) {
			for (let pad = 0; pad < 4; pad++) {
				const session = new ObservationSession();
				session.assistant([toolCallBlock("call-u", "read", { path: "a.txt" })]);
				const output = `${"p".repeat(pad)}${char.repeat(3000)}`;
				session.toolResult("call-u", "read", output);

				const { path } = exportOf(session);
				const result = readExport(path).records.find((record) => record.kind === "tool_result");
				const text = readJsonString(result?.text) ?? "";

				assert.doesNotMatch(text, /\uFFFD/, `${char} with ${pad} pad bytes`);

				const [head, tail] = text.split(/\n\[… \d+ bytes cut by the transcript export …\]\n/);
				assert.ok(Buffer.byteLength(head) <= TOOL_RESULT_CAP_BYTES / 2, `head of ${char}, pad ${pad}`);
				assert.ok(Buffer.byteLength(tail) <= TOOL_RESULT_CAP_BYTES / 2, `tail of ${char}, pad ${pad}`);
				assert.ok(Buffer.byteLength(head) > TOOL_RESULT_CAP_BYTES / 2 - 4, `head of ${char}, pad ${pad} too short`);
				assert.ok(Buffer.byteLength(tail) > TOOL_RESULT_CAP_BYTES / 2 - 4, `tail of ${char}, pad ${pad} too short`);
			}
		}
	});

	void it("cuts long string arguments of a tool call the same way", () => {
		const session = new ObservationSession();
		const content = "c".repeat(10_000);
		session.assistant([toolCallBlock("call-w", "write", { path: "big.txt", content })]);

		const { path } = exportOf(session);
		const call = readExport(path).records.find((record) => record.kind === "tool_call");
		const args = objectField(call, "args");
		const written = readJsonString(args.content) ?? "";

		assert.equal(args.path, "big.txt");
		assert.equal(Buffer.byteLength(written) < 4200, true);
		assert.match(written, /\[… 5904 bytes cut by the transcript export …\]/);
	});

	void it("names the child, the session and the export time in the header", () => {
		const session = new ObservationSession();
		session.user("Hello.");

		const { path, sessionFile } = exportOf(session);
		const { header } = readExport(path);

		assert.deepEqual(
			{ ...header, dropped: undefined },
			{
				kind: "export",
				format: "pi-subagents-transcript-export",
				version: 1,
				child: { id: "a1b2", name: "auth-scout", agent: "scout" },
				sessionFile,
				cwd: "/work",
				exportedAt: new Date(OBSERVATION_T0 + 120_000).toISOString(),
				records: 1,
				toolResultCapBytes: TOOL_RESULT_CAP_BYTES,
				cappedToolResults: 0,
				notes: [],
				dropped: undefined,
			},
		);
	});

	void it("writes a private file, and reports a missing transcript", () => {
		const session = new ObservationSession();
		session.user("Hello.");
		const { result, path } = exportOf(session);

		assert.deepEqual(result, { kind: "ok", records: 1, bytes: statSync(path).size, cappedToolResults: 0 });
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.equal(statSync(join(path, "..")).mode & 0o777, 0o700);

		const missing = writeTranscriptExport(
			{ sessionFile: join(createTestDir(), "none.jsonl"), child: { id: "x", name: "x", agent: "x" } },
			join(createTestDir(), "out.jsonl"),
			OBSERVATION_T0,
			TRANSCRIPT_EXPORTS_MAX_BYTES,
		);

		assert.deepEqual(missing, { kind: "missing" });
	});

	void it("writes an export up to the size limit and refuses a larger one without writing anything", () => {
		const session = new ObservationSession();
		session.user(`Long prompt: ${"p".repeat(10_000)}`);
		const { path, sessionFile } = exportOf(session);
		const bytes = statSync(path).size;
		const source = { sessionFile, child: { id: "a1b2", name: "auth-scout", agent: "scout" } };
		const dir = join(createTestDir(), "exports", "observer");

		const atLimit = writeTranscriptExport(source, join(dir, "at-limit.jsonl"), OBSERVATION_T0 + 120_000, bytes);
		assert.deepEqual(atLimit, { kind: "ok", records: 1, bytes, cappedToolResults: 0 });

		const refusedDir = join(createTestDir(), "exports", "observer");
		const over = writeTranscriptExport(source, join(refusedDir, "over.jsonl"), OBSERVATION_T0 + 120_000, bytes - 1);
		assert.deepEqual(over, { kind: "too-large", bytes, maxBytes: bytes - 1 });
		assert.equal(existsSync(refusedDir), false, "no file, no temporary file, no folder");
	});

	void it("notes a last line still being written", () => {
		const session = new ObservationSession();
		session.user("Hello.");
		session.assistant([textBlock("half written")]);
		const dir = createTestDir();
		const sessionFile = join(dir, "child.jsonl");
		session.write(sessionFile, { truncateLast: true });
		const path = join(dir, "out.jsonl");

		writeTranscriptExport(
			{ sessionFile, child: { id: "a", name: "a", agent: "a" } },
			path,
			OBSERVATION_T0,
			TRANSCRIPT_EXPORTS_MAX_BYTES,
		);
		const file = readExport(path);

		assert.deepEqual(file.header.notes, ["the last line is still being written; it was skipped"]);
		assert.equal(file.records.length, 1);
	});
});
