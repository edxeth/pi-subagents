import { join } from "node:path";
import { describe, it } from "node:test";
import { resumeSubagentSession } from "../../src/resume/resume-service.ts";
import type { PersistedSubagentLaunchMetadata } from "../../src/session/session-files.ts";
import { writeSubagentLaunchMetadataEntry } from "../../src/session/session-files.ts";
import {
	readSubagentTimeoutSidecar,
	writeSubagentTimeoutSidecar,
} from "../../src/child-run/timeout/timeout-sidecar.ts";
import { registerSubagentResumeTool, type ResumeToolRuntime } from "../../src/resume/resume-tool.ts";
import { assert, createTestDir, existsSync, readFileSync, writeExecutable, writeFileSync } from "../support/index.ts";
import { toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";

const SPAWN_GRANT_VARS = [
	"PI_SUBAGENT_SPAWNABLE",
	"PI_SUBAGENT_SPAWN_BUDGET",
	"PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE",
	"PI_SUBAGENT_SPAWN_DEPTH",
] as const;

function withoutAmbientSpawnGrant<T>(run: () => T) {
	const saved = SPAWN_GRANT_VARS.map((name) => [name, process.env[name]] as const);

	for (const [name] of saved) delete process.env[name];

	try {
		return run();
	} finally {
		for (const [name, value] of saved) {
			if (value == null) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

function writeTimedOutSession(
	dir: string,
	name: string,
	options: { blocksResume: boolean; budget?: Partial<PersistedSubagentLaunchMetadata> },
) {
	const sessionFile = join(dir, name);
	writeFileSync(
		sessionFile,
		`${JSON.stringify({
			type: "session",
			version: 3,
			id: "s",
			timestamp: new Date().toISOString(),
			cwd: dir,
		})}\n`,
	);
	writeSubagentLaunchMetadataEntry(sessionFile, {
		version: 1,
		timestamp: new Date().toISOString(),
		name: "runaway",
		mode: "background",
		sessionMode: "lineage-only",
		parentClosePolicy: "terminate",
		async: true,
		denyTools: [],
		noContextFiles: false,
		noSession: false,
		agentConfigDir: dir,
		cwd: dir,
		boundarySystemPrompt: false,
		...options.budget,
	});
	writeSubagentTimeoutSidecar(sessionFile, { kind: "timeout", blocksResume: options.blocksResume });

	return sessionFile;
}

function createResumeRuntime() {
	const emptyResult = { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };
	const emptyWatch = async () => emptyResult;

	const resumeToolRuntime: ResumeToolRuntime = {
		isMuxAvailable: () => true,
		isHerdrAppSetup: () => true,
		getShellReadyDelayMs: () => 0,
		watchBackgroundSubagent: emptyWatch,
		watchSubagent: emptyWatch,
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
		wireSubagentSteerBack: () => {},
		getLaunchedSubagentResult: async () => ({ content: [], details: {} }),
	};

	return resumeToolRuntime;
}

function registerResumeTool(runtime: ResumeToolRuntime) {
	const recorder = new ExtensionRecorder();
	registerSubagentResumeTool(recorder, () => true, runtime);
	const tool = recorder.tools.get("subagent_resume");

	if (!tool) throw new Error("subagent_resume tool was not registered");

	return tool;
}

function withFakePi<T>(bin: string, run: () => Promise<T>) {
	const original = process.env.PI_SUBAGENT_PI_COMMAND;
	process.env.PI_SUBAGENT_PI_COMMAND = bin;

	return run().finally(() => {
		if (original == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
		else process.env.PI_SUBAGENT_PI_COMMAND = original;
	});
}

void describe("timeout resume guard", () => {
	void it("refuses an agent-initiated resume under on-timeout: block-resume", async () => {
		const dir = createTestDir();
		const spawnMarker = join(dir, "child-started.txt");

		const bin = writeExecutable(
			dir,
			"marker-pi",
			`#!/usr/bin/env bash\nprintf started > ${JSON.stringify(spawnMarker)}\n`,
		);

		await withFakePi(bin, async () => {
			const sessionFile = writeTimedOutSession(dir, "blocked-child.jsonl", { blocksResume: true });
			const tool = registerResumeTool(createResumeRuntime());

			await assert.rejects(
				() => tool.execute("call-1", { sessionFile }, undefined, undefined, toolContext()),
				/stopped this sub-agent because it went past its time limit[\s\S]*does not allow a resume[\s\S]*smaller task/,
			);
			assert.equal(existsSync(spawnMarker), false, "the guard must refuse before any child is started");
		});
	});

	void it("names the no-output limit when an idle-timeout blocks resume", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "marker-pi", "#!/usr/bin/env bash\nexit 0\n");
		await withFakePi(bin, async () => {
			const sessionFile = writeTimedOutSession(dir, "idle-blocked-child.jsonl", { blocksResume: true });
			writeSubagentTimeoutSidecar(sessionFile, { kind: "idle-timeout", blocksResume: true });
			const tool = registerResumeTool(createResumeRuntime());

			await assert.rejects(
				() => tool.execute("call-idle", { sessionFile }, undefined, undefined, toolContext()),
				/stopped this sub-agent because it went past its limit for time without output/,
			);
		});
	});

	void it("still resumes a timed-out session under the default report policy", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "quiet-pi", "#!/usr/bin/env bash\nexit 0\n");
		await withFakePi(bin, async () => {
			const sessionFile = writeTimedOutSession(dir, "recoverable-child.jsonl", { blocksResume: false });

			const running = await withoutAmbientSpawnGrant(() =>
				resumeSubagentSession(
					{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, mode: "background" },
					createResumeRuntime(),
				),
			);

			assert.equal(running.sessionFile, sessionFile);
			assert.ok(running.childProcess, "a timeout alone must not make a session unrecoverable");
			assert.equal(
				readSubagentTimeoutSidecar(sessionFile),
				null,
				"a resume clears the spent verdict so a clean run releases the session",
			);
		});
	});

	void it("re-arms the budgets from launch metadata so a resumed runaway is still bounded", async () => {
		const dir = createTestDir();
		const envDump = join(dir, "child-env.txt");

		const bin = writeExecutable(
			dir,
			"env-pi",
			`#!/usr/bin/env bash\nenv | grep '^PI_SUBAGENT_\\(TIMEOUT\\|IDLE_TIMEOUT\\)' | sort > ${JSON.stringify(envDump)}\n`,
		);

		await withFakePi(bin, async () => {
			const sessionFile = writeTimedOutSession(dir, "rearmed-child.jsonl", {
				blocksResume: false,
				budget: { timeout: 45, idleTimeout: 20, idleAlert: 300, timeoutWarnThreshold: "80%", onTimeout: "report" },
			});

			const running = await withoutAmbientSpawnGrant(() =>
				resumeSubagentSession(
					{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, mode: "background" },
					createResumeRuntime(),
				),
			);

			assert.deepEqual(running.timeoutBudget, { timeoutSeconds: 45, idleTimeoutSeconds: 20 });
			assert.equal(running.idleAlertSeconds, 300, "the parent watches the resumed child with the agent's idle-alert");
			assert.equal(running.timeoutBlocksResume, undefined);

			await new Promise((resolve) => running.childProcess?.once("exit", resolve));
			const childEnv = readFileSync(envDump, "utf8");
			assert.match(childEnv, /^PI_SUBAGENT_IDLE_TIMEOUT=20$/m);
			assert.match(childEnv, /^PI_SUBAGENT_TIMEOUT=45$/m);
			assert.match(childEnv, /^PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD=80%$/m);
			assert.match(childEnv, /^PI_SUBAGENT_TIMEOUT_STARTED_AT=\d+$/m);
		});
	});

	void it("carries the resume block into a resumed run that times out again", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "quiet-pi", "#!/usr/bin/env bash\nexit 0\n");
		await withFakePi(bin, async () => {
			const sessionFile = writeTimedOutSession(dir, "blocked-again.jsonl", {
				blocksResume: false,
				budget: { timeout: 30, onTimeout: "block-resume" },
			});

			const running = await withoutAmbientSpawnGrant(() =>
				resumeSubagentSession(
					{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, mode: "background" },
					createResumeRuntime(),
				),
			);

			assert.deepEqual(running.timeoutBudget, { timeoutSeconds: 30 });
			assert.equal(running.timeoutBlocksResume, true);
		});
	});
});
