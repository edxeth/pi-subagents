import { resolveResumeHerdrPlacementPolicy } from "../resume-invocation.ts";
import { type ResumeServiceRuntime, type ResumeSessionInput, resumeSubagentSession } from "../resume-service.ts";
import { isolateAmbientSpawnGrant } from "../../../test/support/ambient-spawn-grant.ts";
import {
	assert,
	createTestDir,
	describe,
	it,
	join,
	readFileSync,
	useOnlyFakeHerdrCore,
	writeExecutable,
	writeFileSync,
} from "../../../test/support/index.ts";
import { readSubagentLaunchMetadata } from "../../session/launch-metadata-reader.ts";
import { resolveResumeLaunchMetadata } from "../resume.ts";
import { writeLaunchMetadataEntry } from "../../../test/support/child-session-records.ts";

isolateAmbientSpawnGrant();

function writeChildSession(dir: string, fileName: string) {
	const sessionFile = join(dir, fileName);
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: "s", timestamp: new Date().toISOString(), cwd: dir })}\n`,
	);

	return sessionFile;
}

async function emptyWatch() {
	return { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };
}

async function resumeWithPiCommand(command: string, input: ResumeSessionInput, isMuxAvailable = false) {
	const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
	process.env.PI_SUBAGENT_PI_COMMAND = command;

	const runtime: ResumeServiceRuntime = {
		isMuxAvailable: () => isMuxAvailable,
		isHerdrAppSetup: () => false,
		getShellReadyDelayMs: () => 0,
		watchBackgroundSubagent: emptyWatch,
		watchSubagent: emptyWatch,
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
	};

	try {
		const running = await resumeSubagentSession(input, runtime);
		await running.completionPromise;

		return running;
	} finally {
		if (originalCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
		else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
	}
}

function resumeWithFakePi(dir: string, input: ResumeSessionInput) {
	return resumeWithPiCommand(writeExecutable(dir, "fake-pi", "#!/usr/bin/env bash\nexit 0\n"), input);
}

void describe("subagent_resume placement", () => {
	void it("keeps the persisted per-agent policy over the current parent default", () => {
		assert.equal(
			resolveResumeHerdrPlacementPolicy(
				{ version: 1, mode: "background", env: "PI_SUBAGENT_HERDR_PLACEMENT=tab", herdrPlacementPolicy: "tab" },
				"auto",
			),
			"tab",
		);
	});

	void it("keeps a persisted per-agent grouped policy over the current parent default", () => {
		assert.equal(
			resolveResumeHerdrPlacementPolicy(
				{ version: 1, mode: "background", env: "PI_SUBAGENT_HERDR_PLACEMENT=grouped", herdrPlacementPolicy: "grouped" },
				"tab",
			),
			"grouped",
		);
	});

	void it("lets the current parent default override a persisted operator policy", () => {
		assert.equal(
			resolveResumeHerdrPlacementPolicy({ version: 1, mode: "background", herdrPlacementPolicy: "same-tab" }, "tab"),
			"tab",
		);
	});

	void it("treats an empty persisted agent value as an explicit auto override", () => {
		assert.equal(
			resolveResumeHerdrPlacementPolicy(
				{ version: 1, mode: "background", env: "PI_SUBAGENT_HERDR_PLACEMENT=", herdrPlacementPolicy: "tab" },
				"same-tab",
			),
			"auto",
		);
	});

	void it("uses the current parent default when old metadata has no persisted policy", () => {
		assert.equal(resolveResumeHerdrPlacementPolicy(undefined, "same-tab"), "same-tab");
	});

	void it("treats an empty current parent value as an explicit auto override", () => {
		assert.equal(
			resolveResumeHerdrPlacementPolicy({ version: 1, mode: "background", herdrPlacementPolicy: "tab" }, ""),
			"auto",
		);
	});
});

void describe("subagent_resume terminal", () => {
	void it("closes the terminal it created when the launch command for it cannot be built", async () => {
		const dir = createTestDir();
		const herdrCoreLog = useOnlyFakeHerdrCore(dir);

		await assert.rejects(
			resumeWithPiCommand(
				"'unterminated",
				{
					requestedBy: "operator",
					hasUI: false,
					trustedProjectCwd: null,
					sessionFile: writeChildSession(dir, "child.jsonl"),
					mode: "interactive",
				},
				true,
			),
			/unterminated quote/,
		);

		const calls = readFileSync(herdrCoreLog, "utf8").trim().split("\n");
		assert.deepEqual(calls.slice(-2), ["kill t7", "rm t7"], calls.join("\n"));
	});
});

void describe("subagent_resume name identity", () => {
	void it("resolves canonical name from persisted launch metadata", async () => {
		const dir = createTestDir();
		const sessionFile = join(dir, "child.jsonl");

		const header = {
			type: "session",
			version: 3,
			id: "child-sess",
			timestamp: new Date().toISOString(),
			cwd: dir,
		};

		writeFileSync(sessionFile, `${JSON.stringify(header)}\n`);

		await writeLaunchMetadataEntry(sessionFile, {
			version: 1,
			timestamp: new Date().toISOString(),
			name: "magician",
			title: "Say hi",
			agent: "magician",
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

		const launchMetadata = readSubagentLaunchMetadata(sessionFile);
		assert.ok(launchMetadata);
		assert.equal(launchMetadata.name, "magician");

		const metadata = resolveResumeLaunchMetadata(sessionFile);
		assert.equal(metadata.name, "magician");
	});

	void it("keeps the persisted launch name over a caller-supplied name", async () => {
		const dir = createTestDir();
		const sessionFile = writeChildSession(dir, "child.jsonl");

		await writeLaunchMetadataEntry(sessionFile, {
			version: 1,
			timestamp: new Date().toISOString(),
			name: "scout",
			agent: "scout",
			mode: "background",
			sessionMode: "lineage-only",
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

		const running = await resumeWithFakePi(dir, {
			requestedBy: "operator",
			hasUI: false,
			trustedProjectCwd: null,
			sessionFile,
			name: "custom-label",
			mode: "background",
		});

		assert.equal(running.name, "scout");
	});

	void it("names a resume without launch metadata or a caller name Resume", async () => {
		const dir = createTestDir();
		const sessionFile = writeChildSession(dir, "empty-child.jsonl");

		const running = await resumeWithFakePi(dir, {
			requestedBy: "operator",
			hasUI: false,
			trustedProjectCwd: null,
			sessionFile,
			mode: "background",
		});

		assert.equal(running.name, "Resume");
	});
});
