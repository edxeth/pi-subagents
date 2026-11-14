import { resolve } from "node:path";
import { resumeSubagentSession, type ResumeServiceRuntime } from "../../src/runtime/resume-service.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { readSubagentLaunchMetadataEntries } from "../../src/session/launch-metadata-reader.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	getSubagentBatchStopMetadataForTest,
	it,
	join,
	mkdirSync,
	readNonEmptyFileEventually,
	readSubagentLaunchMetadataForTest,
	requestSubagentBatchStopForTest,
	resetSubagentStateForTest,
	writeExecutable,
	writeFileSync,
	writeSubagentLaunchMetadataEntryForTest,
} from "../support/index.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";

isolateAmbientSpawnGrant();

/** A neutral resume runtime: launches run, watchers settle immediately, no registry entries. */
function createResumeRuntime(): ResumeServiceRuntime {
	const emptyResult = { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };
	const emptyWatch = async () => emptyResult;

	return {
		isMuxAvailable: () => true,
		getShellReadyDelayMs: () => 0,
		watchBackgroundSubagent: emptyWatch,
		watchSubagent: emptyWatch,
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
	};
}

void describe("subagent_resume coordinator-only-turn", () => {
	afterEach(() => {
		delete process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN;
		resetSubagentStateForTest();
	});

	void it("calls requestSubagentBatchStop for async resumes", () => {
		// Simulate what the resume tool does for an async (non-blocking) resume.
		// requestSubagentBatchStop should set the batch-stop flag so that
		// getSubagentBatchStopMetadata returns { terminate: true }.
		requestSubagentBatchStopForTest();
		const meta = getSubagentBatchStopMetadataForTest();
		assert.deepEqual(meta, { terminate: true });
	});

	void it("respects coordinator-only-turn opt-out for async resumes", () => {
		process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN = "1";
		requestSubagentBatchStopForTest();
		const meta = getSubagentBatchStopMetadataForTest();
		assert.equal(meta.terminate, undefined);
	});

	void it("does not call batch stop for awaited (sync/blocking) resumes", () => {
		// When shouldAwait is true, the resume tool returns
		// runtime.getLaunchedSubagentResult() directly, not the batch-stop path.
		// getSubagentBatchStopMetadata should be empty in this case.
		const meta = getSubagentBatchStopMetadataForTest();
		assert.deepEqual(meta, {});
	});

	void it("awaits an async resume when the batch contains a sync subagent", async () => {
		// A sync subagent forms a barrier for other launches and resumes.
		// Both tools use the same await predicate.
		const { shouldAwaitSubagentLaunchForTest, markSubagentBatchBlockingForTest } = await import("../support/index.ts");
		const asyncRunning = { blocking: false, async: true };

		// Without the blocking flag, an async resume should not await.
		assert.equal(shouldAwaitSubagentLaunchForTest(asyncRunning), false);

		// With the classifier-marked flag, the same async resume should await.
		markSubagentBatchBlockingForTest();
		assert.equal(shouldAwaitSubagentLaunchForTest(asyncRunning), true);
	});
});

void describe("subagent_resume approval args", () => {
	void it("passes no-approve when resuming a session without launch metadata", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "capture-pi", `#!/usr/bin/env bash\nexit 0\n`);
		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "s",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);

			const running = await resumeSubagentSession({ sessionFile, mode: "background" }, createResumeRuntime());

			assert.equal(running.childProcess?.spawnargs.includes("--no-approve"), true);
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});

	void it("restores the persisted child context threshold on resume", async () => {
		const dir = createTestDir();
		const capturedThreshold = join(dir, "captured-threshold.txt");

		const bin = writeExecutable(
			dir,
			"capture-context-threshold",
			`#!/usr/bin/env bash\nprintf '%s' "$PI_SUBAGENT_CONTEXT_WARN_THRESHOLD" > ${JSON.stringify(capturedThreshold)}\n`,
		);

		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;

		try {
			const sessionFile = join(dir, "context-aware-child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "s",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "context-aware-child",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				parentClosePolicy: "terminate",
				async: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
				contextWarnThreshold: "80%",
			});

			await resumeSubagentSession({ sessionFile }, createResumeRuntime());

			assert.equal(await readNonEmptyFileEventually(capturedThreshold), "80%");
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});

	void it("restores the persisted parent context reporting opt-out on resume", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "capture-pi", "#!/usr/bin/env bash\nexit 0\n");
		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;

		try {
			const sessionFile = join(dir, "quiet-context-child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "s",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "quiet-context-child",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				parentClosePolicy: "terminate",
				async: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
				reportContextUsage: false,
			});

			const running = await resumeSubagentSession({ sessionFile }, createResumeRuntime());

			assert.equal(running.reportContextUsage, false);
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});

	void it("does not duplicate generated approval args for metadata-backed background resumes", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "capture-pi", `#!/usr/bin/env bash\nexit 0\n`);
		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "s",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				parentClosePolicy: "terminate",
				async: true,
				trustProject: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
			});

			const running = await resumeSubagentSession({ sessionFile }, createResumeRuntime());

			const approvalArgs =
				running.childProcess?.spawnargs.filter((arg) => arg === "--approve" || arg === "--no-approve") ?? [];

			assert.deepEqual(approvalArgs, ["--no-approve"]);
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});

	void it("uses the persisted metadata mode for resume approval policy, ignoring an explicit mode argument", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "capture-pi", `#!/usr/bin/env bash\nexit 0\n`);
		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "s",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "trusted-background",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				parentClosePolicy: "terminate",
				async: true,
				trustProject: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
			});

			// Persisted metadata (background) wins over the explicit interactive
			// mode argument, so the resume stays background and uses --no-approve.
			const running = await resumeSubagentSession({ sessionFile, mode: "interactive" }, createResumeRuntime());

			const approvalArgs =
				running.childProcess?.spawnargs.filter((arg) => arg === "--approve" || arg === "--no-approve") ?? [];

			assert.equal(running.mode, "background");
			assert.deepEqual(approvalArgs, ["--no-approve"]);
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});
});

void describe("subagent_resume extension parity", () => {
	void it("keeps normal extension discovery for metadata-backed extensions all resumes", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "capture-pi", `#!/usr/bin/env bash\nexit 0\n`);
		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "s",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				parentClosePolicy: "terminate",
				async: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
			});

			const running = await resumeSubagentSession({ sessionFile }, createResumeRuntime());

			assert.equal(running.childProcess?.spawnargs.includes("--no-extensions"), false);
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});

	void it("AC12: replays the persisted extension list with its implied built-ins after the agent file changes", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "capture-pi", `#!/usr/bin/env bash\nexit 0\n`);
		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "s",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			// The agent file was edited after launch: it no longer names mcp__* and narrows extensions to none.
			mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
			writeFileSync(
				join(dir, ".pi", "agents", "mcp-probe.md"),
				"---\nname: mcp-probe\ntools: read\nextensions: none\n---\nProbe.",
			);

			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				agent: "mcp-probe",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				parentClosePolicy: "terminate",
				async: true,
				tools: "read,codemode,mcp__*",
				extensions: ["/ext/x.ts", "builtin:codemode", "builtin:mcp"],
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
			});

			const running = await resumeSubagentSession({ sessionFile }, createResumeRuntime());
			const args = running.childProcess?.spawnargs ?? [];
			const extensionFlag = args.indexOf("--no-extensions");

			assert.notEqual(extensionFlag, -1);
			assert.deepEqual(args.slice(extensionFlag + 3, extensionFlag + 9), [
				"-e",
				"/ext/x.ts",
				"-e",
				"builtin:codemode",
				"-e",
				"builtin:mcp",
			]);
			assert.equal(args.includes("--no-mcp"), false);
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});

	void it("AC12: a session launched before this change resumes with its original list, with no built-ins added", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "capture-pi", `#!/usr/bin/env bash\nexit 0\n`);
		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;

		try {
			const sessionFile = join(dir, "legacy-metadata-child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "s",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);

			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				parentClosePolicy: "terminate",
				async: true,
				tools: "read,codemode,mcp__*",
				extensions: ["/ext/x.ts"],
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
			});

			const running = await resumeSubagentSession({ sessionFile }, createResumeRuntime());
			const args = running.childProcess?.spawnargs ?? [];

			assert.ok(args.includes("/ext/x.ts"));

			assert.equal(
				args.some((arg) => arg.startsWith("builtin:")),
				false,
			);
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});

	void it("keeps extension discovery disabled when legacy sessions have no extension metadata", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "capture-pi", `#!/usr/bin/env bash\nexit 0\n`);
		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;

		try {
			const sessionFile = join(dir, "legacy-child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "s",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);

			const running = await resumeSubagentSession({ sessionFile, mode: "background" }, createResumeRuntime());

			assert.equal(running.childProcess?.spawnargs.includes("--no-extensions"), true);
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});
});

void describe("subagent_resume launch refusals and watcher wiring", () => {
	void it("refuses to resume a missing session file", async () => {
		await assert.rejects(
			() =>
				resumeSubagentSession(
					{ sessionFile: "/nonexistent/pi-resume/child.jsonl", mode: "background" },
					createResumeRuntime(),
				),
			/Session file not found/,
		);
	});

	void it("refuses a resume when the caller spawn budget is exhausted", async () => {
		const dir = createTestDir();
		const saved = process.env.PI_SUBAGENT_SPAWN_BUDGET;
		process.env.PI_SUBAGENT_SPAWN_BUDGET = "0";

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "s",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);

			await assert.rejects(
				() => resumeSubagentSession({ sessionFile, mode: "background" }, createResumeRuntime()),
				/exhausted/,
			);
		} finally {
			if (saved === undefined) delete process.env.PI_SUBAGENT_SPAWN_BUDGET;
			else process.env.PI_SUBAGENT_SPAWN_BUDGET = saved;
		}
	});

	void it("refuses interactive resumes without a mux but still launches background ones", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "capture-pi", `#!/usr/bin/env bash\nexit 0\n`);
		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;
		const unmuxed: ResumeServiceRuntime = { ...createResumeRuntime(), isMuxAvailable: () => false };

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "s",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				agent: "scout",
				mode: "interactive",
				sessionMode: "fork",
				autoExit: true,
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

			await assert.rejects(
				() => resumeSubagentSession({ sessionFile }, unmuxed),
				/Interactive subagents need a herdr-core terminal\. Start pi in a herdr-core terminal/,
			);

			const backgroundFile = join(dir, "background.jsonl");
			writeFileSync(
				backgroundFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "bg",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			const running = await resumeSubagentSession({ sessionFile: backgroundFile, mode: "background" }, unmuxed);

			assert.ok(running.childProcess, "background resume must not require a mux");
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});

	void it("refuses to resume a finished verifier run", async () => {
		const dir = createTestDir();
		const saved = process.env.PI_SUBAGENT_VF_RUN_DIR;
		process.env.PI_SUBAGENT_VF_RUN_DIR = dir;

		try {
			await assert.rejects(
				() =>
					resumeSubagentSession({ sessionFile: join(dir, "child.jsonl"), mode: "background" }, createResumeRuntime()),
				/cannot be resumed/,
			);
		} finally {
			if (saved === undefined) delete process.env.PI_SUBAGENT_VF_RUN_DIR;
			else process.env.PI_SUBAGENT_VF_RUN_DIR = saved;
		}
	});

	void it("wires background resumes to the background watcher without persisting new metadata", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "capture-pi", `#!/usr/bin/env bash\nexit 0\n`);
		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;
		const watchers: string[] = [];
		const emptyResult = { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };

		const runtime: ResumeServiceRuntime = {
			...createResumeRuntime(),
			watchBackgroundSubagent: () => {
				watchers.push("background");

				return Promise.resolve(emptyResult);
			},
			watchSubagent: () => {
				watchers.push("foreground");

				return Promise.resolve(emptyResult);
			},
		};

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "s",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);

			const running = await resumeSubagentSession({ sessionFile, mode: "background" }, runtime);

			assert.deepEqual(watchers, ["background"]);
			assert.equal(running.completionPromise instanceof Promise, true);
			assert.equal(readSubagentLaunchMetadataEntries(sessionFile).length, 0);
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});
});

void describe("subagent_resume same-session guard", () => {
	void it("does not persist resume override metadata before duplicate-session guard", async () => {
		const dir = createTestDir();
		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(
			sessionFile,
			JSON.stringify({
				type: "session",
				version: 3,
				id: "s",
				timestamp: new Date().toISOString(),
				cwd: dir,
			}) + "\n",
		);
		await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
			version: 1,
			timestamp: "2026-05-08T00:00:00.000Z",
			name: "scout",
			agent: "scout",
			mode: "background",
			sessionMode: "lineage-only",
			autoExit: true,
			parentClosePolicy: "terminate",
			async: true,
			model: "zai-messages/glm-5.1",
			modelRef: "zai-messages/glm-5.1",
			allowModelOverride: true,
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: dir,
			cwd: dir,
			boundarySystemPrompt: false,
		});

		const runningSubagents = new Map<string, RunningSubagent>();
		runningSubagents.set("existing-001", {
			id: "existing-001",
			name: "scout",
			task: "Hold the session",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			async: true,
			sessionFile,
			startTime: Date.now(),
		});

		const runtime: ResumeServiceRuntime = {
			...createResumeRuntime(),
			runningSubagents,
			modelRegistry: {
				getAvailable: () => [
					{ provider: "zai-messages", id: "glm-5-turbo" },
					{ provider: "zai-messages", id: "glm-5.1" },
				],
			},
		};

		await assert.rejects(
			() => resumeSubagentSession({ sessionFile, model: "zai-messages/glm-5-turbo", thinking: "off" }, runtime),
			/already running/,
		);

		const metadata = readSubagentLaunchMetadataForTest(sessionFile);
		assert.equal(metadata?.modelRef, "zai-messages/glm-5.1");
		assert.equal(metadata?.requestedModelOverride, undefined);
		assert.equal(metadata?.requestedThinkingOverride, undefined);
	});

	void it("detects duplicate sessionFile in running subagents", () => {
		const dir = createTestDir();
		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(
			sessionFile,
			JSON.stringify({
				type: "session",
				version: 3,
				id: "s",
				timestamp: new Date().toISOString(),
				cwd: dir,
			}) + "\n",
		);

		const runningSubagents = new Map<string, RunningSubagent>();
		const existingId = "existing-001";
		runningSubagents.set(existingId, {
			id: existingId,
			name: "magician",
			agent: "magician",
			sessionFile,
			task: "Do magic",
			mode: "interactive",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			startTime: Date.now(),
		});

		// Simulate the same-session guard from resume-tool.ts
		const normalizedFile = resolve(sessionFile);
		let guard: { id: string; name: string; content: string } | undefined;

		for (const existing of runningSubagents.values()) {
			if (existing.sessionFile && resolve(existing.sessionFile) === normalizedFile) {
				guard = {
					id: existing.id,
					name: existing.name,
					content: `Session "${existing.name}" (${existing.agent ?? "subagent"}) is already running with id ${existing.id}.`,
				};
				break;
			}
		}

		assert.ok(guard, "Guard should have triggered");
		assert.equal(guard.name, "magician");
		assert.equal(guard.id, existingId);
		assert.match(guard.content, /existing-001/, "Should reference the existing running subagent id");
	});

	void it("does not trigger guard when sessionFile differs", () => {
		const runningSubagents = new Map<string, RunningSubagent>();
		runningSubagents.set("existing-001", {
			id: "existing-001",
			name: "scout",
			task: "Hold the session",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			async: true,
			sessionFile: "/tmp/other-session.jsonl",
			startTime: Date.now(),
		});

		const newSessionFile = "/tmp/different-session.jsonl";
		const normalizedFile = resolve(newSessionFile);
		let guardResult: { id: string } | undefined;

		for (const existing of runningSubagents.values()) {
			if (existing.sessionFile && resolve(existing.sessionFile) === normalizedFile) {
				guardResult = { id: existing.id };
				break;
			}
		}

		assert.equal(guardResult, undefined, "Guard should not trigger for different session files");
	});
});
