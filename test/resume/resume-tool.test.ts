import { resumeSubagentSession, type ResumeServiceRuntime } from "../../src/resume/resume-service.ts";
import { symlinkSync } from "node:fs";
import type { RunningSubagent } from "../../src/types.ts";
import {
	readSubagentLaunchMetadataEntries,
	readSubagentLaunchMetadata,
} from "../../src/session/launch-metadata-reader.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	readNonEmptyFileEventually,
	writeExecutable,
	writeFileSync,
} from "../support/index.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { shouldAwaitSubagentLaunch } from "../../src/child-run/running-registry.ts";
import {
	getSubagentBatchStopMetadata,
	markSubagentBatchBlocking,
	requestSubagentBatchStop,
} from "../../src/child-run/coordinator-turn-stop.ts";
import { resetSubagentState } from "../support/running-subagents.ts";
import { writeLaunchMetadataEntry } from "../support/child-session-records.ts";

isolateAmbientSpawnGrant();

function createResumeRuntime() {
	const emptyResult = { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };
	const emptyWatch = async () => emptyResult;

	const resumeServiceRuntime: ResumeServiceRuntime = {
		isMuxAvailable: () => true,
		isHerdrAppSetup: () => true,
		getShellReadyDelayMs: () => 0,
		watchBackgroundSubagent: emptyWatch,
		watchSubagent: emptyWatch,
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
	};

	return resumeServiceRuntime;
}

function writeChildSession(dir: string) {
	const sessionFile = join(dir, "child.jsonl");
	writeFileSync(
		sessionFile,
		JSON.stringify({ type: "session", version: 3, id: "s", timestamp: new Date().toISOString(), cwd: dir }) + "\n",
	);

	return sessionFile;
}

void describe("subagent_resume coordinator-only-turn", () => {
	afterEach(() => {
		delete process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN;
		resetSubagentState();
	});

	void it("respects coordinator-only-turn opt-out for async resumes", () => {
		process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN = "1";
		requestSubagentBatchStop();
		const meta = getSubagentBatchStopMetadata();
		assert.equal(meta.terminate, undefined);
	});

	void it("awaits an async resume when the batch contains a sync subagent", () => {
		const asyncRunning = { blocking: false, async: true };

		assert.equal(shouldAwaitSubagentLaunch(asyncRunning), false);

		markSubagentBatchBlocking();
		assert.equal(shouldAwaitSubagentLaunch(asyncRunning), true);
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

			const running = await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, mode: "background" },
				createResumeRuntime(),
			);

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
			await writeLaunchMetadataEntry(sessionFile, {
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

			await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile },
				createResumeRuntime(),
			);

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
			await writeLaunchMetadataEntry(sessionFile, {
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

			const running = await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile },
				createResumeRuntime(),
			);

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
			await writeLaunchMetadataEntry(sessionFile, {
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

			const running = await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile },
				createResumeRuntime(),
			);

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
			await writeLaunchMetadataEntry(sessionFile, {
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

			const running = await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, mode: "interactive" },
				createResumeRuntime(),
			);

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
			await writeLaunchMetadataEntry(sessionFile, {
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

			const running = await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile },
				createResumeRuntime(),
			);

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
			mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
			writeFileSync(
				join(dir, ".pi", "agents", "mcp-probe.md"),
				"---\nname: mcp-probe\ntools: read\nextensions: none\n---\nProbe.",
			);

			await writeLaunchMetadataEntry(sessionFile, {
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

			const running = await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile },
				createResumeRuntime(),
			);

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

			await writeLaunchMetadataEntry(sessionFile, {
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

			const running = await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile },
				createResumeRuntime(),
			);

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

			const running = await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, mode: "background" },
				createResumeRuntime(),
			);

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
					{
						requestedBy: "operator",
						hasUI: false,
						trustedProjectCwd: null,
						sessionFile: "/nonexistent/pi-resume/child.jsonl",
						mode: "background",
					},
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
				() =>
					resumeSubagentSession(
						{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, mode: "background" },
						createResumeRuntime(),
					),
				/exhausted/,
			);
		} finally {
			if (saved === undefined) delete process.env.PI_SUBAGENT_SPAWN_BUDGET;
			else process.env.PI_SUBAGENT_SPAWN_BUDGET = saved;
		}
	});

	void it("refuses interactive resumes without a mux, or with a UI outside the Herdr app, but still launches background ones", async () => {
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
			await writeLaunchMetadataEntry(sessionFile, {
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
				() =>
					resumeSubagentSession(
						{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile },
						unmuxed,
					),
				/Interactive subagents need a herdr-core terminal\. Start pi in a herdr-core terminal/,
			);

			await assert.rejects(
				() =>
					resumeSubagentSession(
						{ requestedBy: "operator", hasUI: true, trustedProjectCwd: null, sessionFile },
						{ ...createResumeRuntime(), isHerdrAppSetup: () => false },
					),
				{
					message:
						"Interactive subagents need the Herdr app (herdr-core + herdr-app); the Herdr TUI is not supported. Start Pi in a Herdr app pane to use scout. Get Herdr: https://herdr.dev",
				},
				"a UI session resumes an interactive child only in the Herdr app setup, even in a herdr-core terminal",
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

			const running = await resumeSubagentSession(
				{
					requestedBy: "operator",
					hasUI: false,
					trustedProjectCwd: null,
					sessionFile: backgroundFile,
					mode: "background",
				},
				unmuxed,
			);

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
					resumeSubagentSession(
						{
							requestedBy: "operator",
							hasUI: false,
							trustedProjectCwd: null,
							sessionFile: join(dir, "child.jsonl"),
							mode: "background",
						},
						createResumeRuntime(),
					),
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

			const running = await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, mode: "background" },
				runtime,
			);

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
		await writeLaunchMetadataEntry(sessionFile, {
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
			() =>
				resumeSubagentSession(
					{
						requestedBy: "operator",
						hasUI: false,
						trustedProjectCwd: null,
						sessionFile,
						model: "zai-messages/glm-5-turbo",
						thinking: "off",
					},
					runtime,
				),
			/already running/,
		);

		const metadata = readSubagentLaunchMetadata(sessionFile);
		assert.equal(metadata?.modelRef, "zai-messages/glm-5.1");
		assert.equal(metadata?.requestedModelOverride, undefined);
		assert.equal(metadata?.requestedThinkingOverride, undefined);
	});

	void it("refuses to resume a session another running child holds, naming that child", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "capture-pi", `#!/usr/bin/env bash\nexit 0\n`);
		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;
		const sessionFile = writeChildSession(dir);

		const runningSubagents = new Map<string, RunningSubagent>();
		runningSubagents.set("existing-001", {
			id: "existing-001",
			name: "magician",
			agent: "magician",
			sessionFile: `${dir}/./child.jsonl`,
			task: "Do magic",
			mode: "interactive",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			startTime: Date.now(),
		});

		try {
			await assert.rejects(
				() =>
					resumeSubagentSession(
						{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, mode: "background" },
						{ ...createResumeRuntime(), runningSubagents },
					),
				/Session "magician" \(magician\) is already running with id existing-001/,
			);
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});

	void it("refuses to resume the caller's own session, which its own process still writes", async () => {
		const dir = createTestDir();
		const sessionFile = writeChildSession(dir);

		await assert.rejects(
			() =>
				resumeSubagentSession(
					{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, mode: "background" },
					{
						...createResumeRuntime(),
						getParentSession: () => ({ sessionId: "s", sessionFile: `${dir}/./child.jsonl` }),
					},
				),
			/is this session itself, and its process is still running\. Launch a subagent for the work instead\./,
		);
	});

	void it("refuses to resume the caller's own session through a symlink to it", async () => {
		const dir = createTestDir();
		const sessionFile = writeChildSession(dir);
		const alias = join(dir, "alias.jsonl");
		symlinkSync(sessionFile, alias);

		await assert.rejects(
			() =>
				resumeSubagentSession(
					{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile: alias, mode: "background" },
					{ ...createResumeRuntime(), getParentSession: () => ({ sessionId: "s", sessionFile }) },
				),
			/is this session itself, and its process is still running\./,
		);
	});

	void it("resumes a session while another child runs on a different session file", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "capture-pi", `#!/usr/bin/env bash\nexit 0\n`);
		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;
		const sessionFile = writeChildSession(dir);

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
			sessionFile: join(dir, "other-session.jsonl"),
			startTime: Date.now(),
		});

		try {
			const running = await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, mode: "background" },
				{ ...createResumeRuntime(), runningSubagents },
			);

			assert.equal(running.sessionFile, sessionFile);
			await running.completionPromise;
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});
});
