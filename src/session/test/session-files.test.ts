import { contentText } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import {
	buildIdentityBlock,
	buildPiPromptArgs,
	generateSubagentSessionFile,
	getDoneSentinelFile,
	getSubagentActivityStartIndex,
	isResumeMode,
	readSubagentExtensionEntry,
	resolveEffectiveSessionMode,
	resolveTaskSessionMode,
	seedSubagentSessionFile,
	SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE,
	writeChildContextBoundaryEntry,
	writeSubagentExtensionEntry,
	writeSubagentLaunchMetadataEntry,
	writeSubagentLaunchMetadataEntryWhenReady,
	writeSubagentModelStateEntries,
} from "../session-files.ts";
import {
	assert,
	createTestDir,
	describe,
	existsSync,
	it,
	join,
	mkdirSync,
	readFileSync,
	SESSION_HEADER,
	writeFileSync,
} from "../../../test/support/index.ts";

function launchMarkerEntry(id: string) {
	return { type: "custom", customType: SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE, id, parentId: null };
}

const SESSION_FILE_POLL_MS = 100;

void describe("getSubagentActivityStartIndex", () => {
	void it("returns 0 for an empty entry list", () => {
		assert.equal(getSubagentActivityStartIndex([]), 0);
	});

	void it("returns 0 when no entry carries the launch metadata marker", () => {
		const entries = [
			{ type: "session", id: "s1" },
			{ type: "message", id: "m1", message: { role: "user", content: [] } },
		];

		assert.equal(getSubagentActivityStartIndex(entries), 0);
	});

	void it("returns the index just after the latest marker", () => {
		const entries = [
			{ type: "session", id: "s1" },
			launchMarkerEntry("seed-1"),
			{ type: "message", id: "m1", message: { role: "user", content: [] } },
		];

		assert.equal(getSubagentActivityStartIndex(entries), 2);
	});

	void it("prefers the last marker when several exist", () => {
		const entries = [launchMarkerEntry("seed-1"), { type: "message", id: "m1" }, launchMarkerEntry("seed-2")];

		assert.equal(getSubagentActivityStartIndex(entries), 3);
	});

	void it("ignores custom entries that are not launch metadata", () => {
		const entries = [
			{ type: "custom", customType: "subagent_roster", id: "roster-1" },
			{ type: "custom", id: "no-type-field" },
			{ type: "session", customType: SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE, id: "s9" },
		];

		assert.equal(getSubagentActivityStartIndex(entries), 0);
	});

	void it("skips entries that are not objects at all", () => {
		const entries = [launchMarkerEntry("seed-1"), "not-an-object", 42, null];

		assert.equal(getSubagentActivityStartIndex(entries), 1);
	});
});

function readLines(path: string) {
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line.trim() !== "");
}

function persistedMetadata(overrides: Partial<Parameters<typeof writeSubagentLaunchMetadataEntryWhenReady>[1]> = {}) {
	return {
		version: 1 as const,
		timestamp: "2026-01-01T00:00:00.000Z",
		name: "worker",
		mode: "background" as const,
		sessionMode: "lineage-only" as const,
		parentClosePolicy: "terminate" as const,
		async: true,
		denyTools: [],
		noContextFiles: false,
		noSession: false,
		boundarySystemPrompt: false,
		agentConfigDir: "/cfg",
		cwd: "/work",
		...overrides,
	};
}

void describe("subagent session file helpers", () => {
	void it("generates unique .jsonl paths inside the session dir", () => {
		const dir = createTestDir();
		const first = generateSubagentSessionFile(dir);
		const second = generateSubagentSessionFile(dir);

		assert.equal(dirname(first), dir);
		assert.match(basename(first), /\.jsonl$/);
		assert.notEqual(first, second);
	});

	void it("places the done sentinel under the OS temp dir, keyed by session base name and id", () => {
		const sentinel = getDoneSentinelFile("/sessions/2026_run-1.jsonl", "child-9");

		assert.equal(sentinel, join(tmpdir(), "pi-subagent-done-2026_run-1-child-9.txt"));
	});

	void it("seeds a lineage-only session with a header that names the parent", () => {
		const dir = createTestDir();
		const child = join(dir, "child", "child.jsonl");

		seedSubagentSessionFile("lineage-only", "/parent/parent.jsonl", child, dir, { sessionName: "worker" });

		const lines = readLines(child);
		assert.equal(lines.length, 1);
		const header = JSON.parse(lines[0]);
		assert.equal(header.type, "session");
		assert.equal(header.parentSession, "/parent/parent.jsonl");
		assert.equal(header.name, "worker");
		assert.equal(header.cwd, dir);

		writeFileSync(child, `${lines[0]}\n{"type":"message","id":"m1"}\n`);
		seedSubagentSessionFile("lineage-only", "/parent/parent.jsonl", child, dir, { sessionName: "worker" });
		assert.equal(readLines(child).length, 2);
	});

	void it("appends a boundary entry chained to the last valid record, skipping malformed lines", () => {
		const dir = createTestDir();
		mkdirSync(dir, { recursive: true });
		const child = join(dir, "child.jsonl");
		writeFileSync(
			child,
			'{"type":"session","version":3,"id":"hdr-1","cwd":"/w"}\n{"type":"message","id":"m1"}\n{corrupt\n',
		);

		writeChildContextBoundaryEntry(child, { name: "worker", spawningAllowed: false }, "BOUNDARY");

		const lines = readLines(child);
		const boundaryLine = lines.at(-1);
		assert.ok(boundaryLine);
		const boundary = JSON.parse(boundaryLine);
		assert.equal(boundary.type, "custom_message");
		assert.equal(boundary.customType, "subagent_boundary");
		assert.equal(boundary.content, "BOUNDARY");
		assert.equal(boundary.display, false);
		assert.deepEqual(boundary.details, { name: "worker", spawningAllowed: false });
		assert.equal(boundary.parentId, "m1");
	});

	void it("writes no boundary entry when the child session file does not exist", () => {
		const dir = createTestDir();
		const missing = join(dir, "missing.jsonl");

		writeChildContextBoundaryEntry(missing, { name: "worker", spawningAllowed: true }, "BOUNDARY");
		assert.equal(existsSync(missing), false);
	});

	void it("writes no launch metadata entry when the session file does not exist", () => {
		const dir = createTestDir();
		const missing = join(dir, "missing.jsonl");

		writeSubagentLaunchMetadataEntry(missing, persistedMetadata());

		assert.equal(existsSync(missing), false);
	});

	void it("appends the launch metadata entry once the session file appears", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		const dir = createTestDir();
		const child = join(dir, "child.jsonl");
		const metadata = persistedMetadata();

		const pending = writeSubagentLaunchMetadataEntryWhenReady(child, metadata, 2000);
		writeFileSync(child, '{"type":"session","version":3,"id":"hdr-1","cwd":"/w"}\n{"type":"message","id":"m1"}\n');
		t.mock.timers.tick(SESSION_FILE_POLL_MS);
		await pending;

		const lines = readLines(child);
		assert.equal(lines.length, 3);
		const entry = JSON.parse(lines[2]);
		assert.equal(entry.type, "custom");
		assert.equal(entry.customType, SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE);
		assert.equal(entry.parentId, "m1");
		assert.equal(entry.data.name, "worker");
	});

	void it("falls back to a header-only session file when the child never appears", async () => {
		const dir = createTestDir();
		const child = join(dir, "never", "child.jsonl");

		await writeSubagentLaunchMetadataEntryWhenReady(child, persistedMetadata({ sessionTitle: "t-1" }), 250);

		const lines = readLines(child);
		assert.equal(lines.length, 2);
		const header = JSON.parse(lines[0]);
		assert.equal(header.type, "session");
		assert.equal(header.name, "t-1");
		assert.equal(header.parentSession, undefined);
		assert.equal(JSON.parse(lines[1]).customType, SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE);
	});

	void it("records model and thinking state as a chained entry pair", () => {
		const dir = createTestDir();
		mkdirSync(dir, { recursive: true });
		const child = join(dir, "model", "child.jsonl");

		writeSubagentModelStateEntries(child, { model: "anthropic/claude", thinking: "high" });

		const lines = readLines(child);
		assert.equal(lines.length, 3);
		const header = JSON.parse(lines[0]);
		const modelChange = JSON.parse(lines[1]);
		const thinkingChange = JSON.parse(lines[2]);
		assert.equal(header.type, "session");
		assert.equal(modelChange.type, "model_change");
		assert.equal(modelChange.provider, "anthropic");
		assert.equal(modelChange.modelId, "claude");
		assert.equal(modelChange.parentId, null);
		assert.equal(thinkingChange.type, "thinking_level_change");
		assert.equal(thinkingChange.parentId, modelChange.id);
		assert.equal(thinkingChange.thinkingLevel, "high");

		const existing = join(dir, "existing.jsonl");
		writeFileSync(existing, '{"type":"session","version":3,"id":"hdr-2","cwd":"/w"}\n{"type":"message","id":"m1"}\n');
		writeSubagentModelStateEntries(existing, { model: "openai/gpt" });
		const existingLines = readLines(existing);
		assert.equal(existingLines.length, 3);
		assert.equal(JSON.parse(existingLines[2]).parentId, "m1");
	});

	void it("writes no model state when the model is missing or has no provider slash", () => {
		const dir = createTestDir();
		const noModel = join(dir, "a.jsonl");
		const noSlash = join(dir, "b.jsonl");

		writeSubagentModelStateEntries(noModel, { model: undefined, thinking: "high" });
		writeSubagentModelStateEntries(noSlash, { model: "bare-model", thinking: "high" });

		assert.equal(existsSync(noModel), false);
		assert.equal(existsSync(noSlash), false);
	});

	void it("round-trips the extension entry through the companion .ext file", () => {
		const dir = createTestDir();
		const path = join(dir, "child.jsonl");

		assert.equal(readSubagentExtensionEntry(path), undefined);
		writeSubagentExtensionEntry(path, undefined);
		assert.equal(existsSync(`${path}.ext`), false);

		writeSubagentExtensionEntry(path, ["one", "two"]);
		assert.deepEqual(readSubagentExtensionEntry(path), ["one", "two"]);

		writeFileSync(`${path}.ext`, "{corrupt");
		assert.equal(readSubagentExtensionEntry(path), undefined);

		writeFileSync(`${path}.ext`, '{"extensions":"not-a-list"}');
		assert.equal(readSubagentExtensionEntry(path), undefined);
	});

	void it("resolves the task session mode from the no-session gate and its seed mode", () => {
		assert.equal(
			resolveTaskSessionMode(
				null,
				() => false,
				() => "fork",
			),
			"lineage-only",
		);
		assert.equal(
			resolveTaskSessionMode(
				null,
				() => true,
				() => "fork",
			),
			"fork",
		);
		assert.equal(
			resolveTaskSessionMode(
				null,
				() => true,
				() => null,
			),
			"lineage-only",
		);
	});

	void it("prefers the agent's session mode over the lineage default", () => {
		assert.equal(resolveEffectiveSessionMode({}, null), "lineage-only");
		assert.equal(resolveEffectiveSessionMode({}, { sessionMode: "fork" }), "fork");
	});

	void it("classifies resume modes exactly", () => {
		assert.equal(isResumeMode("interactive"), true);
		assert.equal(isResumeMode("background"), true);
		assert.equal(isResumeMode("standalone"), false);
		assert.equal(isResumeMode(undefined), false);
	});

	void it("prepends a separator only for artifact tasks followed by more arguments", () => {
		assert.deepEqual(buildPiPromptArgs(["a", "b"], "@file.txt", false), ["", "/skill:a", "/skill:b", "@file.txt"]);
		assert.deepEqual(buildPiPromptArgs([], "@file.txt", true), ["", "@file.txt"]);
		assert.deepEqual(buildPiPromptArgs([], "@file.txt", false), ["@file.txt"]);
		assert.deepEqual(buildPiPromptArgs(["a"], "task", true), ["/skill:a", "task"]);
		assert.deepEqual(buildPiPromptArgs([], "task", false), ["task"]);
	});

	void it("joins the agent body and system prompt, dropping blank parts", () => {
		assert.equal(buildIdentityBlock({ body: "BODY" }, "PROMPT"), "BODY\n\nPROMPT");
		assert.equal(buildIdentityBlock({ body: "BODY" }, undefined), "BODY");
		assert.equal(buildIdentityBlock(null, "PROMPT"), "PROMPT");
		assert.equal(buildIdentityBlock({ body: "   " }, "PROMPT"), "PROMPT");
		assert.equal(buildIdentityBlock(null, undefined), "");
	});
});

void describe("fork seeding", () => {
	void it("keeps non-roster custom entries and re-chains the inherited branch", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");

		const parentEntries = [
			{ ...SESSION_HEADER, cwd: dir },
			{ type: "message", id: "root-user", parentId: null, message: { role: "user", content: [] } },
			{ type: "custom", customType: "subagent_roster", id: "roster-1", parentId: "root-user" },
			{ type: "custom", customType: "other_marker", id: "other-1", parentId: "roster-1" },
			{ type: "message", id: "final-assistant", parentId: "other-1", message: { role: "assistant", content: [] } },
		];

		writeFileSync(parent, `${parentEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		seedSubagentSessionFile("fork", parent, child, dir, { activeLeafId: "final-assistant" });

		const lines = readLines(child);
		assert.equal(lines.length, 4);
		const parsed = lines.map((line) => JSON.parse(line));
		assert.equal(parsed[1]?.id, "root-user");
		assert.equal(parsed[2]?.id, "other-1");
		assert.equal(parsed[2]?.customType, "other_marker");
		assert.equal(parsed[3]?.id, "final-assistant");
		assert.equal(parsed[1]?.parentId, null);
		assert.equal(parsed[2]?.parentId, "root-user");
		assert.equal(parsed[3]?.parentId, "other-1");
	});

	void it("keeps the retained history when a compaction's first kept entry is a dropped roster message", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");
		const timestamp = new Date(0).toISOString();

		const user = (id: string, parentId: string | null, text: string) => ({
			type: "message",
			id,
			parentId,
			timestamp,
			message: { role: "user", content: [{ type: "text", text }], timestamp: 0 },
		});

		const parentEntries = [
			{ ...SESSION_HEADER, cwd: dir, timestamp },
			user("old-user", null, "summarized question"),
			{
				type: "custom_message",
				customType: "subagent_roster",
				id: "roster-1",
				parentId: "old-user",
				timestamp,
				content: "roster",
				display: false,
			},
			user("kept-user", "roster-1", "retained question"),
			{
				type: "compaction",
				id: "compaction-1",
				parentId: "kept-user",
				timestamp,
				summary: "Earlier work summarized.",
				firstKeptEntryId: "roster-1",
				tokensBefore: 100,
			},
			user("new-user", "compaction-1", "next question"),
		];

		writeFileSync(parent, `${parentEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		seedSubagentSessionFile("fork", parent, child, dir, { activeLeafId: "new-user" });

		const texts = SessionManager.open(child, dir, dir)
			.buildSessionProjection()
			.messages.flatMap((message) => (message.role === "user" ? [contentText(message.content)] : []));

		assert.deepEqual(texts, ["retained question", "next question"]);
	});

	void it("preserves an existing child file when the inherited branch is empty", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");

		const parentEntries = [
			{ ...SESSION_HEADER, cwd: dir },
			{ type: "custom", customType: "subagent_roster", id: "roster-1", parentId: null },
		];

		writeFileSync(parent, `${parentEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		writeFileSync(child, '{"type":"session","id":"child-hdr","version":3}\n{"type":"message","id":"m1"}\n');

		seedSubagentSessionFile("fork", parent, child, dir, { activeLeafId: "roster-1" });

		const lines = readLines(child);
		assert.equal(lines.length, 2);
		assert.equal(JSON.parse(lines[1]).id, "m1");
	});
});
