import { resolveResumeHerdrPlacementPolicy } from "../resume-invocation.ts";
import { type ResumeServiceRuntime, type ResumeSessionInput, resumeSubagentSession } from "../resume-service.ts";
import type { RunningSubagent } from "../../types.ts";
import { isolateAmbientSpawnGrant } from "../../../test/support/ambient-spawn-grant.ts";
import {
	assert,
	createTestDir,
	describe,
	it,
	join,
	writeExecutable,
	writeFileSync,
} from "../../../test/support/index.ts";
import {
	readSubagentLaunchMetadataForTest,
	resolveResumeLaunchMetadataForTest,
	writeSubagentLaunchMetadataEntryForTest,
} from "../../../test/support/project.ts";

isolateAmbientSpawnGrant();

/** A child session file with only its header, as a launch leaves it. */
function writeChildSession(dir: string, fileName: string): string {
	const sessionFile = join(dir, fileName);
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: "s", timestamp: new Date().toISOString(), cwd: dir })}\n`,
	);

	return sessionFile;
}

/** A watcher that settles at once with an empty result. */
async function emptyWatch() {
	return { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };
}

/** Resume through the real resume service with a Pi command that exits at once and watchers that settle at once. */
async function resumeWithFakePi(dir: string, input: ResumeSessionInput): Promise<RunningSubagent> {
	const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
	process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(dir, "fake-pi", "#!/usr/bin/env bash\nexit 0\n");

	const runtime: ResumeServiceRuntime = {
		isMuxAvailable: () => false,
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

		await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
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

		const launchMetadata = readSubagentLaunchMetadataForTest(sessionFile);
		assert.ok(launchMetadata);
		assert.equal(launchMetadata.name, "magician");

		const metadata = resolveResumeLaunchMetadataForTest(sessionFile);
		assert.equal(metadata.name, "magician");
	});

	// The persisted launch name is the child's identity; a caller-supplied name only labels the resume.
	void it("keeps the persisted launch name over a caller-supplied name", async () => {
		const dir = createTestDir();
		const sessionFile = writeChildSession(dir, "child.jsonl");

		await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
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

		const running = await resumeWithFakePi(dir, { sessionFile, name: "custom-label", mode: "background" });

		assert.equal(running.name, "scout");
	});

	void it("names a resume without launch metadata or a caller name Resume", async () => {
		const dir = createTestDir();
		const sessionFile = writeChildSession(dir, "empty-child.jsonl");

		const running = await resumeWithFakePi(dir, { sessionFile, mode: "background" });

		assert.equal(running.name, "Resume");
	});
});
