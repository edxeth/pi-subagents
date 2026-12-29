import { join } from "node:path";
import { describe, it } from "node:test";
import { resumeSubagentSession } from "../../src/resume/resume-service.ts";
import type { PersistedSubagentLaunchMetadata } from "../../src/session/session-files.ts";
import { writeSubagentLaunchMetadataEntry } from "../../src/session/session-files.ts";
import {
	readSubagentTimeoutSidecar,
	writeSubagentTimeoutSidecar,
} from "../../src/child-run/timeout/timeout-sidecar.ts";
import { watchBackgroundSubagentWithRuntime } from "../../src/child-run/watch/background-watch.ts";
import { signalChildGroup } from "../../src/process/process-group-stop.ts";
import { registerSubagentResumeTool, type ResumeToolRuntime } from "../../src/resume/resume-tool.ts";
import { assert, createTestDir, existsSync, writeExecutable, writeFileSync } from "../support/index.ts";
import { withoutAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { readWhenChildClosed } from "../support/child-process-end.ts";
import { toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";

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
		watchBackgroundSubagent: emptyWatch,
		watchSubagent: emptyWatch,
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
				/run was ended by its time limit[\s\S]*does not allow a resume[\s\S]*smaller task/,
			);
			assert.equal(existsSync(spawnMarker), false, "the guard must refuse before any child is started");
		});
	});

	void it("names the idle limit when an idle-timeout blocks resume", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "marker-pi", "#!/usr/bin/env bash\nexit 0\n");
		await withFakePi(bin, async () => {
			const sessionFile = writeTimedOutSession(dir, "idle-blocked-child.jsonl", { blocksResume: true });
			writeSubagentTimeoutSidecar(sessionFile, { kind: "idle-timeout", blocksResume: true });
			const tool = registerResumeTool(createResumeRuntime());

			await assert.rejects(
				() => tool.execute("call-idle", { sessionFile }, undefined, undefined, toolContext()),
				/run was ended by its limit for time without activity/,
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

			const childEnv = await readWhenChildClosed(running, envDump);
			assert.match(childEnv, /^PI_SUBAGENT_IDLE_TIMEOUT=20$/m);
			assert.match(childEnv, /^PI_SUBAGENT_TIMEOUT=45$/m);
			assert.match(childEnv, /^PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD=80$/m);
			assert.match(childEnv, /^PI_SUBAGENT_TIMEOUT_STARTED_AT=\d+$/m);
		});
	});

	void it("starts a session of an older version whose stored warn threshold cannot be read, with the default warning", async () => {
		const dir = createTestDir();
		const envDump = join(dir, "child-env.txt");

		const bin = writeExecutable(
			dir,
			"env-pi",
			`#!/usr/bin/env bash\nenv | grep '^PI_SUBAGENT_TIMEOUT_WARN' > ${JSON.stringify(envDump)}\n`,
		);

		await withFakePi(bin, async () => {
			const sessionFile = writeTimedOutSession(dir, "older-child.jsonl", {
				blocksResume: false,
				budget: { timeout: 45, timeoutWarnThreshold: "eighty" },
			});

			const running = await withoutAmbientSpawnGrant(() =>
				resumeSubagentSession(
					{ requestedBy: "model", hasUI: false, trustedProjectCwd: null, sessionFile, mode: "background" },
					createResumeRuntime(),
				),
			);

			assert.equal(await readWhenChildClosed(running, envDump), "PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD=80\n");
		});
	});

	void it("refuses the model, not the operator, after a run that completed in its report phase under block-resume", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "quiet-pi", "#!/usr/bin/env bash\nexit 0\n");
		await withFakePi(bin, async () => {
			const sessionFile = writeTimedOutSession(dir, "reported-child.jsonl", {
				blocksResume: false,
				budget: { timeout: 100, onTimeout: "block-resume" },
			});

			const resume = (requestedBy: "model" | "operator") =>
				withoutAmbientSpawnGrant(() =>
					resumeSubagentSession(
						{ requestedBy, hasUI: false, trustedProjectCwd: null, sessionFile, mode: "background" },
						createResumeRuntime(),
					),
				);

			const running = await resume("operator");
			// WARNING: just after the report phase began at 80 s: a parent that first looks long after it needs the child's own evidence, and this fake child leaves none.
			running.startTime = Date.now() - 81_000;

			const result = await watchBackgroundSubagentWithRuntime(
				running,
				{ terminateBackgroundChildProcess: signalChildGroup },
				new AbortController().signal,
			);

			assert.equal(result.exitCode, 0);
			assert.deepEqual(result.endedInReportPhase, { seconds: 100 });
			assert.equal(result.timedOut, undefined, "the run completed; nothing stopped it");

			await assert.rejects(resume("model"), /run was ended by its time limit[\s\S]*does not allow a resume/);
			assert.ok((await resume("operator")).childProcess);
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
