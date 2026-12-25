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
});
