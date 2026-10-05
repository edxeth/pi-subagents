import {
	afterEach,
	assert,
	describe,
	it,
	join,
	mkdirSync,
	readSubagentLaunchMetadataForTest,
	resetSubagentStateForTest,
	writeFileSync,
	writeSubagentLaunchMetadataEntryForTest,
} from "../support/index.ts";

void describe("auto-exit persistence (legacy background metadata)", () => {
	afterEach(() => {
		resetSubagentStateForTest();
	});

	void it("preserves auto-exit: false in persisted metadata", async () => {
		const dir = "/tmp/pi-subagent-test-" + Math.random().toString(16).slice(2);
		mkdirSync(dir, { recursive: true });
		const sessionFile = join(dir, "child.jsonl");

		// Write minimal session header
		writeFileSync(
			sessionFile,
			JSON.stringify({
				type: "session",
				version: 3,
				id: "test-session",
				timestamp: new Date().toISOString(),
				cwd: dir,
			}) + "\n",
		);

		// Write metadata with auto-exit: false (as the agent file specifies)
		await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
			version: 1,
			timestamp: new Date().toISOString(),
			name: "test-child",
			mode: "background",
			sessionMode: "lineage-only",
			autoExit: false,
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			model: "nahcrof/deepseek-v4-flash",
			thinking: "low",
			modelRef: "nahcrof/deepseek-v4-flash:low",
			tools: "read,bash,grep,find,ls",
			denyTools: ["subagent", "subagent_resume", "subagent_kill"],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: "/tmp/pi-subagent-test",
			cwd: dir,
			boundarySystemPrompt: false,
		});

		// Read back the metadata
		const metadata = readSubagentLaunchMetadataForTest(sessionFile);
		assert.ok(metadata, "metadata should be readable");
		assert.equal(metadata.autoExit, false, "autoExit should be false in persisted metadata");
		assert.equal(metadata.model, "nahcrof/deepseek-v4-flash", "model should be preserved");
		assert.equal(metadata.thinking, "low", "thinking should be preserved");
		assert.equal(metadata.tools, "read,bash,grep,find,ls", "tools should be preserved");
	});

	void it("keeps legacy background auto-exit: false metadata readable", async () => {
		const dir = "/tmp/pi-subagent-test-" + Math.random().toString(16).slice(2);
		mkdirSync(dir, { recursive: true });
		const sessionFile = join(dir, "child.jsonl");

		// Session header
		writeFileSync(
			sessionFile,
			JSON.stringify({
				type: "session",
				version: 3,
				id: "test-session-2",
				timestamp: new Date().toISOString(),
				cwd: dir,
			}) + "\n",
		);

		// Write metadata as it would be persisted after the fix
		await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
			version: 1,
			timestamp: new Date().toISOString(),
			name: "resume-child",
			mode: "background",
			sessionMode: "fork",
			autoExit: false,
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			model: "zai-messages/glm-5-turbo",
			thinking: "low",
			modelRef: "zai-messages/glm-5-turbo:low",
			denyTools: ["subagent", "subagent_resume", "subagent_kill"],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: dir,
			cwd: dir,
			boundarySystemPrompt: true,
		});

		// Legacy metadata remains readable so the resume service can identify the
		// background mode before applying its forced auto-exit policy.
		const metadata = readSubagentLaunchMetadataForTest(sessionFile);
		assert.ok(metadata, "metadata should be readable");

		assert.equal(metadata.mode, "background");
		assert.equal(metadata.autoExit, false, "legacy auto-exit should remain readable");

		// Verify model params are also preserved
		assert.equal(metadata.modelRef, "zai-messages/glm-5-turbo:low", "modelRef with thinking should be preserved");
	});

	void it("handles missing auto-exit field gracefully (no agent default)", async () => {
		const dir = "/tmp/pi-subagent-test-" + Math.random().toString(16).slice(2);
		mkdirSync(dir, { recursive: true });
		const sessionFile = join(dir, "child.jsonl");

		writeFileSync(
			sessionFile,
			JSON.stringify({
				type: "session",
				version: 3,
				id: "test-session-3",
				timestamp: new Date().toISOString(),
				cwd: dir,
			}) + "\n",
		);

		// Metadata without autoExit field
		await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
			version: 1,
			timestamp: new Date().toISOString(),
			name: "no-autoexit-child",
			mode: "background",
			sessionMode: "lineage-only",
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: dir,
			cwd: dir,
			boundarySystemPrompt: false,
		});

		const metadata = readSubagentLaunchMetadataForTest(sessionFile);
		assert.ok(metadata, "metadata should be readable even without autoExit");
		// autoExit should be undefined when not set
		assert.equal(metadata.autoExit, undefined, "autoExit should be undefined when not in metadata");
	});

	void it("round-trips auto-exit: true correctly", async () => {
		const dir = "/tmp/pi-subagent-test-" + Math.random().toString(16).slice(2);
		mkdirSync(dir, { recursive: true });
		const sessionFile = join(dir, "child.jsonl");

		writeFileSync(
			sessionFile,
			JSON.stringify({
				type: "session",
				version: 3,
				id: "test-session-4",
				timestamp: new Date().toISOString(),
				cwd: dir,
			}) + "\n",
		);

		await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
			version: 1,
			timestamp: new Date().toISOString(),
			name: "autoexit-child",
			mode: "background",
			sessionMode: "fork",
			autoExit: true,
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			model: "nahcrof/deepseek-v4-flash",
			modelRef: "nahcrof/deepseek-v4-flash",
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: dir,
			cwd: dir,
			boundarySystemPrompt: true,
		});

		const metadata = readSubagentLaunchMetadataForTest(sessionFile);
		assert.ok(metadata, "metadata should be readable");
		assert.equal(metadata.autoExit, true, "autoExit should be true");
		assert.equal(metadata.model, "nahcrof/deepseek-v4-flash", "model preserved");
	});
});
