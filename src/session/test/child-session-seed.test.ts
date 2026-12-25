import { isJsonObject } from "../session-json.ts";
import { readSubagentLaunchMetadata } from "../launch-metadata-reader.ts";
import {
	type PersistedSubagentLaunchMetadata,
	readSubagentExtensionEntry,
	seedSubagentSessionFile,
	writeSubagentExtensionEntry,
	writeSubagentLaunchMetadataEntry,
	writeSubagentModelStateEntries,
} from "../session-files.ts";
import {
	ASSISTANT_MSG,
	assert,
	createTestDir,
	describe,
	it,
	join,
	MODEL_CHANGE,
	readFileSync,
	SESSION_HEADER,
	USER_MSG,
	writeFileSync,
} from "../../../test/support/index.ts";
import { getEntries } from "../../../test/support/project.ts";

function launchMetadata(cwd: string) {
	return {
		version: 1,
		timestamp: "2026-06-01T00:00:00.000Z",
		name: "child-audit",
		title: "Child audit",
		sessionTitle: "(scout) Child audit",
		agent: "scout",
		mode: "background",
		sessionMode: "fork",
		parentClosePolicy: "terminate",
		async: true,
		model: "provider/model",
		thinking: "high",
		modelRef: "provider/model:high",
		allowModelOverride: true,
		modelSource: "launch-override",
		tools: "read,bash",
		skills: "none",
		denyTools: ["bash"],
		extensions: [],
		noContextFiles: false,
		noSession: false,
		agentConfigDir: cwd,
		cwd,
		boundarySystemPrompt: true,
	} satisfies PersistedSubagentLaunchMetadata;
}

void describe("child session seed", () => {
	void it("seeds a child session and persists its launch facts", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");
		writeFileSync(
			parent,
			`${[SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
		);
		const metadata = launchMetadata(dir);

		seedSubagentSessionFile("fork", parent, child, dir, {
			sessionName: metadata.sessionTitle,
			activeLeafId: "asst-001",
		});
		writeSubagentModelStateEntries(child, metadata);
		writeSubagentLaunchMetadataEntry(child, metadata);
		writeSubagentExtensionEntry(child, metadata.extensions);

		const entries = getEntries(child).filter(isJsonObject);
		assert.equal(entries[0].type, "session");
		assert.equal(entries[0].parentSession, parent);
		assert.equal(entries[0].name, metadata.sessionTitle);
		assert.equal(
			entries.some((entry) => entry.type === "model_change"),
			true,
		);
		assert.equal(
			entries.some((entry) => entry.type === "thinking_level_change"),
			true,
		);
		assert.deepEqual(readSubagentLaunchMetadata(child), metadata);
		assert.deepEqual(readSubagentExtensionEntry(child), []);
	});

	void it("strips inherited subagent rosters from fork seeds", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent-roster.jsonl");
		const child = join(dir, "child-roster.jsonl");

		const roster = {
			type: "custom_message",
			customType: "subagent_roster",
			id: "roster-001",
			parentId: "asst-001",
			content: "hidden agent names",
		};

		writeFileSync(
			parent,
			`${[SESSION_HEADER, USER_MSG, ASSISTANT_MSG, roster].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
		);

		seedSubagentSessionFile("fork", parent, child, dir, { activeLeafId: roster.id });

		const seeded = readFileSync(child, "utf8");
		assert.doesNotMatch(seeded, /subagent_roster/);
	});

	void it("re-chains parentId when a roster sits mid-branch so no context is truncated", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent-mid.jsonl");
		const child = join(dir, "child-mid.jsonl");
		const msg1 = { type: "message", id: "m1", parentId: null, message: { role: "user", content: "first" } };
		const roster = { type: "custom_message", customType: "subagent_roster", id: "r1", parentId: "m1", content: "x" };
		const msg2 = { type: "message", id: "m2", parentId: "r1", message: { role: "assistant", content: "second" } };
		const leaf = { type: "message", id: "m3", parentId: "m2", message: { role: "user", content: "third" } };
		writeFileSync(parent, `${[SESSION_HEADER, msg1, roster, msg2, leaf].map((e) => JSON.stringify(e)).join("\n")}\n`);

		seedSubagentSessionFile("fork", parent, child, dir, { activeLeafId: "m3" });

		const entries = readFileSync(child, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));

		const byId = new Map(entries.filter((e) => e.id).map((e) => [e.id, e]));
		assert.ok(!byId.has("r1"), "roster stripped");
		assert.equal(byId.get("m2")?.parentId, "m1");
		assert.equal(byId.get("m3")?.parentId, "m2");

		for (const e of byId.values()) {
			if (e.parentId != null) assert.ok(byId.has(e.parentId), `dangling parentId ${e.parentId}`);
		}
	});
});
