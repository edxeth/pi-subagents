import { once } from "node:events";
import { readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach } from "node:test";
import { asyncProperty, assert as checkProperty, array, boolean, constantFrom, integer, record } from "fast-check";
import { resumeSubagentSession, type ResumeServiceRuntime } from "../../src/runtime/resume-service.ts";
import { claimResumeStart } from "../../src/runtime/resume-starts.ts";
import { completedSubagentResults } from "../../src/runtime/state.ts";
import { registerSubagentResumeTool } from "../../src/tools/resume-tool.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { assert, createTestDir, describe, existsSync, it, writeExecutable, writeFileSync } from "../support/index.ts";
import { resetSubagentStateForTest } from "../support/project.ts";
import { createOverlay, disposeCreatedOverlays } from "../tools/overlay-harness.ts";

isolateAmbientSpawnGrant();

const savedCommand = process.env.PI_SUBAGENT_PI_COMMAND;

afterEach(() => {
	disposeCreatedOverlays();
	resetSubagentStateForTest();

	if (savedCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
	else process.env.PI_SUBAGENT_PI_COMMAND = savedCommand;
});

const emptyResult = () => ({ name: "", task: "", summary: "", exitCode: 0, elapsed: 0 }) satisfies SubagentResult;

function serviceRuntime(runningSubagents = new Map<string, RunningSubagent>()) {
	const runtime: ResumeServiceRuntime = {
		isMuxAvailable: () => true,
		getShellReadyDelayMs: () => 0,
		watchBackgroundSubagent: async () => emptyResult(),
		watchSubagent: async () => emptyResult(),
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents,
	};

	return runtime;
}

function countStarts(dir: string) {
	const log = join(dir, "starts.log");
	process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
		dir,
		"fake-pi",
		`#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\ncat > /dev/null\n`,
	);

	return (sessionFile: string) =>
		existsSync(log)
			? readFileSync(log, "utf8")
					.split("\n")
					.filter((line) => line.split(" ").includes(sessionFile)).length
			: 0;
}

function writeBackgroundSession(dir: string, name: string) {
	const sessionFile = join(dir, `${name}.jsonl`);
	const timestamp = "2026-12-08T00:00:00.000Z";

	const metadata = {
		version: 1,
		timestamp,
		name,
		mode: "background",
		sessionMode: "lineage-only",
		parentClosePolicy: "terminate",
		async: true,
		autoExit: true,
		spawnBudget: 0,
		spawnableAgents: [],
		denyTools: ["subagent", "subagent_resume", "subagent_kill"],
		noContextFiles: false,
		noSession: false,
		agentConfigDir: dir,
		cwd: dir,
		boundarySystemPrompt: false,
	};

	writeFileSync(
		sessionFile,
		[
			JSON.stringify({ type: "session", version: 3, id: name, timestamp, cwd: dir }),
			JSON.stringify({ type: "custom", customType: "pi-subagents_launch_metadata", id: "m0", data: metadata }),
			"",
		].join("\n"),
	);

	return sessionFile;
}

async function childrenExited(runnings: Array<RunningSubagent | undefined>) {
	await Promise.all(
		runnings.map(async (running) => {
			const child = running?.childProcess;

			if (!child) return;
			child.ref();

			if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
		}),
	);
}

function resumeTool(runtime: ResumeServiceRuntime, wired: RunningSubagent[]) {
	const recorder = new ExtensionRecorder();
	registerSubagentResumeTool(recorder, () => true, {
		...runtime,
		wireSubagentSteerBack: (_pi, running) => wired.push(running),
		getLaunchedSubagentResult: () => Promise.reject(new Error("an async resume returns before the child ends")),
	});
	const tool = recorder.tools.get("subagent_resume");
	assert.ok(tool, "the resume tool is registered");

	return (sessionFile: string) =>
		tool.execute("resume-call", { sessionFile, task: "Continue." }, undefined, undefined, toolContext({ cwd: "/tmp" }));
}

void describe("overlapping resumes of one saved session start at most one child, from subagent_resume and the /subagents overlay", () => {
	void it("start one child when two subagent_resume calls overlap, and refuse the other before it starts one", async () => {
		const dir = createTestDir();
		const starts = countStarts(dir);
		const sessionFile = writeBackgroundSession(dir, "child");
		const runtime = serviceRuntime();
		const wired: RunningSubagent[] = [];
		const resume = resumeTool(runtime, wired);

		const outcomes = await Promise.allSettled([resume(sessionFile), resume(sessionFile)]);
		await childrenExited(wired);

		assert.deepEqual(
			outcomes.map((outcome) => outcome.status),
			["fulfilled", "rejected"],
		);
		const refusal = outcomes[1];
		assert.ok(refusal.status === "rejected");
		assert.match(String(refusal.reason), /already being resumed/);
		assert.equal(starts(sessionFile), 1);
		assert.equal(wired.length, 1);
		assert.equal([...runtime.runningSubagents.values()].filter((r) => r.sessionFile === sessionFile).length, 1);
	});

	void it("start one child when an overlay resume and a subagent_resume call overlap", async () => {
		const dir = createTestDir();
		const starts = countStarts(dir);
		const sessionFile = writeBackgroundSession(dir, "child");
		const overlayWired: RunningSubagent[] = [];

		const { overlay, runtime, ui } = createOverlay({
			cwd: dir,
			runtime: { ...serviceRuntime(), wireSubagentSteerBack: (_pi, running) => overlayWired.push(running) },
		});

		completedSubagentResults.set("done-child", {
			...emptyResult(),
			name: "child",
			id: "done-child",
			sessionFile,
			mode: "background",
			status: "completed",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			async: true,
			deliveredTo: null,
		});

		overlay.handleInput("\x1b[C");
		await new Promise<void>((resolve) => setImmediate(resolve));
		overlay.handleInput("m");

		for (const key of "Continue.") overlay.handleInput(key);

		const toolWired: RunningSubagent[] = [];
		const resume = resumeTool(runtime, toolWired);
		overlay.handleInput("\r");

		const toolOutcome = await resume(sessionFile).then(() => "fulfilled" as const, String);

		const deadline = Date.now() + 10_000;

		while (!ui.notifications.some((n) => /Resumed child|Failed/.test(n.message)) && Date.now() < deadline) {
			// oxlint-disable-next-line no-await-in-loop -- waits for the overlay's own async resume to report
			await new Promise<void>((resolve) => setImmediate(resolve));
		}

		await childrenExited([...overlayWired, ...toolWired]);

		const overlayNote = ui.notifications.find((n) => /Resumed child|Failed/.test(n.message));
		assert.ok(overlayNote, "the overlay reported its resume");
		assert.equal(overlayNote.message, "Resumed child.");
		assert.match(toolOutcome, /already being resumed/);
		assert.equal(starts(sessionFile), 1);
		assert.equal(overlayWired.length + toolWired.length, 1);
	});

	void it("let a retry start the child after a resume failed before its child started", async () => {
		const dir = createTestDir();
		const starts = countStarts(dir);
		const sessionFile = writeBackgroundSession(dir, "child");
		let failNext = true;

		const runtime: ResumeServiceRuntime = {
			...serviceRuntime(),
			getContextWindow: () => {
				if (!failNext) return undefined;
				failNext = false;
				throw new Error("model registry unavailable");
			},
		};

		const wired: RunningSubagent[] = [];
		const resume = resumeTool(runtime, wired);

		await assert.rejects(resume(sessionFile), /model registry unavailable/);
		assert.equal(starts(sessionFile), 0);

		await resume(sessionFile);
		await childrenExited(wired);

		assert.equal(starts(sessionFile), 1);
	});

	void it("start each of two unrelated sessions when their resumes overlap", async () => {
		const dir = createTestDir();
		const starts = countStarts(dir);
		const first = writeBackgroundSession(dir, "first");
		const second = writeBackgroundSession(dir, "second");
		const wired: RunningSubagent[] = [];
		const resume = resumeTool(serviceRuntime(), wired);

		await Promise.all([resume(first), resume(second)]);
		await childrenExited(wired);

		assert.equal(starts(first), 1);
		assert.equal(starts(second), 1);
	});

	void it("refuse a subagent_resume through a symlink alias of a session whose child runs", async () => {
		const dir = createTestDir();
		const starts = countStarts(dir);
		const sessionFile = writeBackgroundSession(dir, "child");
		const alias = join(dir, "alias.jsonl");
		symlinkSync(sessionFile, alias);
		const wired: RunningSubagent[] = [];
		const resume = resumeTool(serviceRuntime(), wired);

		await resume(sessionFile);
		await assert.rejects(resume(alias), /is already running with id/);
		await childrenExited(wired);

		assert.equal(starts(sessionFile) + starts(alias), 1);
		assert.equal(wired.length, 1);
	});

	void it("refuse an overlay resume through a symlink alias of a session whose child the tool started", async () => {
		const dir = createTestDir();
		const starts = countStarts(dir);
		const sessionFile = writeBackgroundSession(dir, "child");
		const alias = join(dir, "alias.jsonl");
		symlinkSync(sessionFile, alias);
		const wired: RunningSubagent[] = [];

		const { overlay, runtime, ui } = createOverlay({
			cwd: dir,
			runtime: { ...serviceRuntime(), wireSubagentSteerBack: (_pi, running) => wired.push(running) },
		});

		await resumeTool(runtime, wired)(sessionFile);
		completedSubagentResults.set("done-alias", {
			...emptyResult(),
			name: "child",
			id: "done-alias",
			sessionFile: alias,
			mode: "background",
			status: "completed",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			async: true,
			deliveredTo: null,
		});

		overlay.handleInput("\x1b[C");
		await new Promise<void>((resolve) => setImmediate(resolve));
		overlay.handleInput("m");

		for (const key of "Continue.") overlay.handleInput(key);

		overlay.handleInput("\r");
		const deadline = Date.now() + 10_000;

		while (!ui.notifications.some((n) => /Resumed child|Failed/.test(n.message)) && Date.now() < deadline) {
			// oxlint-disable-next-line no-await-in-loop -- waits for the overlay's own async resume to report
			await new Promise<void>((resolve) => setImmediate(resolve));
		}

		await childrenExited(wired);

		assert.match(
			ui.notifications.find((n) => /Resumed child|Failed/.test(n.message))?.message ?? "",
			/^Failed: .*is already running with id/,
		);
		assert.equal(starts(sessionFile) + starts(alias), 1);
		assert.equal(wired.length, 1);
	});

	void it("resume a session while the running map holds a child whose session file or alias is gone", async () => {
		const dir = createTestDir();
		const starts = countStarts(dir);
		const goneFile = writeBackgroundSession(dir, "gone");
		const danglingAlias = join(dir, "dangling.jsonl");
		symlinkSync(goneFile, danglingAlias);
		const runtime = serviceRuntime();
		const wired: RunningSubagent[] = [];
		const resume = resumeTool(runtime, wired);
		await resume(goneFile);
		const stale = wired[0];
		runtime.runningSubagents.set("stale-alias", { ...stale, id: "stale-alias", sessionFile: danglingAlias });
		rmSync(goneFile);

		const sessionFile = writeBackgroundSession(dir, "other");
		await resume(sessionFile);
		await childrenExited(wired);

		assert.equal(starts(sessionFile), 1);
	});

	void it("refuse a resume from a reloaded extension while the earlier instance still starts that session's child", async () => {
		const dir = createTestDir();
		const sessionFile = writeBackgroundSession(dir, "child");

		const reloaded: { claimResumeStart: typeof claimResumeStart } = await import(
			new URL("../../src/runtime/resume-starts.ts?reload=1", import.meta.url).href
		);

		const release = claimResumeStart(sessionFile);
		assert.throws(() => reloaded.claimResumeStart(sessionFile), /already being resumed/);
		release();
		reloaded.claimResumeStart(sessionFile)();
	});

	void it("start at most one child per session for any mix of overlapping and failing resumes", async () => {
		await checkProperty(
			asyncProperty(
				array(record({ session: integer({ min: 0, max: 2 }), fails: boolean() }), { minLength: 1, maxLength: 6 }),
				constantFrom("tool", "service"),
				async (attempts, entry) => {
					const dir = createTestDir();
					const starts = countStarts(dir);
					const sessions = [0, 1, 2].map((index) => writeBackgroundSession(dir, `s${index}`));
					const failing = new Set(attempts.flatMap((attempt, index) => (attempt.fails ? [index] : [])));
					const runningSubagents = new Map<string, RunningSubagent>();
					const runnings: RunningSubagent[] = [];

					const outcomes = await Promise.allSettled(
						attempts.map((attempt, index) => {
							const runtime: ResumeServiceRuntime = {
								...serviceRuntime(runningSubagents),
								getContextWindow: () => {
									if (failing.has(index)) throw new Error(`attempt ${index} fails to start`);

									return undefined;
								},
							};

							if (entry === "tool") return resumeTool(runtime, runnings)(sessions[attempt.session]);

							return resumeSubagentSession(
								{ trustedProjectCwd: null, sessionFile: sessions[attempt.session], task: "go" },
								runtime,
							).then((running) => runnings.push(running));
						}),
					);

					await childrenExited(runnings);

					for (const [index, sessionFile] of sessions.entries()) {
						const tried = attempts.flatMap((attempt, at) => (attempt.session === index ? [at] : []));
						const succeeded = tried.filter((at) => outcomes[at].status === "fulfilled");
						assert.ok(starts(sessionFile) <= 1, `session ${index} started ${starts(sessionFile)} children`);
						assert.equal(succeeded.length, starts(sessionFile));

						if (tried.length > 0 && !attempts[tried[0]].fails) {
							assert.equal(outcomes[tried[0]].status, "fulfilled", `first attempt on session ${index}`);
						}
					}

					runningSubagents.clear();

					for (const sessionFile of sessions) {
						// oxlint-disable-next-line no-await-in-loop -- one retry after the other
						const running = await resumeSubagentSession(
							{ trustedProjectCwd: null, sessionFile, task: "again" },
							serviceRuntime(runningSubagents),
						);

						runnings.push(running);
					}

					await childrenExited(runnings);
				},
			),
			{ numRuns: 25 },
		);
	});
});
