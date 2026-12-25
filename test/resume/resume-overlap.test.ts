import { once } from "node:events";
import { chmodSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach } from "node:test";
import { asyncProperty, assert as checkProperty, array, boolean, constantFrom, integer, record } from "fast-check";
import { resumeSubagentSession, type ResumeServiceRuntime } from "../../src/resume/resume-service.ts";
import { claimResumeStart, matchSessionFile } from "../../src/resume/resume-starts.ts";
import { completedSubagentResults, runningSubagents as globalRunningSubagents } from "../../src/child-run/state.ts";
import { registerSubagentResumeTool } from "../../src/resume/resume-tool.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import {
	assert,
	createTestDir,
	describe,
	existsSync,
	herdrCoreCalls,
	it,
	useOnlyFakeHerdrCore,
	writeExecutable,
	writeFileSync,
} from "../support/index.ts";
import { createOverlay, disposeCreatedOverlays } from "../support/overlay-harness.ts";
import { resetSubagentState } from "../support/running-subagents.ts";

isolateAmbientSpawnGrant();

const savedCommand = process.env.PI_SUBAGENT_PI_COMMAND;

afterEach(() => {
	for (const [key, value] of savedHerdrEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}

	savedHerdrEnv.clear();
	disposeCreatedOverlays();
	resetSubagentState();

	if (savedCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
	else process.env.PI_SUBAGENT_PI_COMMAND = savedCommand;
});

const emptyResult = () => ({ name: "", task: "", summary: "", exitCode: 0, elapsed: 0 }) satisfies SubagentResult;

function serviceRuntime(runningSubagents = new Map<string, RunningSubagent>()) {
	const runtime: ResumeServiceRuntime = {
		isMuxAvailable: () => true,
		isHerdrAppSetup: () => true,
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

function writeBackgroundSession(dir: string, name: string, childCwd = dir, mode = "background") {
	const sessionFile = join(dir, `${name}.jsonl`);
	const timestamp = "2026-12-08T00:00:00.000Z";

	const metadata = {
		version: 1,
		timestamp,
		name,
		mode,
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
		cwd: childCwd,
		boundarySystemPrompt: false,
	};

	writeFileSync(
		sessionFile,
		[
			JSON.stringify({ type: "session", version: 3, id: name, timestamp, cwd: childCwd }),
			JSON.stringify({ type: "custom", customType: "pi-subagents_launch_metadata", id: "m0", data: metadata }),
			"",
		].join("\n"),
	);

	return sessionFile;
}

const savedHerdrEnv = new Map<string, string | undefined>();

function useHerdrCoreForTest(dir: string, behavior: Record<string, string>) {
	for (const key of ["PATH", "FAKE_HC_LOG", "FAKE_HC_LABELS", ...Object.keys(behavior)]) {
		if (!savedHerdrEnv.has(key)) savedHerdrEnv.set(key, process.env[key]);
	}

	const log = useOnlyFakeHerdrCore(dir);
	countStarts(dir);
	Object.assign(process.env, behavior);

	return log;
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

function parentRuntime(sessionFile: string) {
	return { ...serviceRuntime(), getParentSession: () => ({ sessionId: "parent", sessionFile }) };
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

	void it("start one child when overlapping resumes name one session through a hard link", async () => {
		const dir = createTestDir();
		const starts = countStarts(dir);
		const sessionFile = writeBackgroundSession(dir, "child");
		const hardLink = join(dir, "hard-link.jsonl");
		linkSync(sessionFile, hardLink);
		const wired: RunningSubagent[] = [];
		const resume = resumeTool(serviceRuntime(), wired);

		const outcomes = await Promise.allSettled([resume(sessionFile), resume(hardLink)]);
		await assert.rejects(resume(hardLink), /is already running with id/);
		await childrenExited(wired);

		assert.deepEqual(
			outcomes.map((outcome) => outcome.status),
			["fulfilled", "rejected"],
		);
		assert.equal(starts(sessionFile) + starts(hardLink), 1);
	});

	void it("start the child on the session file the relative path names in the caller's folder, not in the child's", async () => {
		const dir = createTestDir();
		const childCwd = join(dir, "child-cwd");
		mkdirSync(childCwd);
		const starts = countStarts(dir);
		const callerFile = writeBackgroundSession(dir, "child", childCwd);
		const childCwdFile = writeBackgroundSession(childCwd, "child", childCwd);
		const wired: RunningSubagent[] = [];
		const resume = resumeTool(serviceRuntime(), wired);
		const callerCwd = process.cwd();
		process.chdir(dir);

		try {
			await Promise.all([resume("child.jsonl"), resume(childCwdFile)]);
		} finally {
			process.chdir(callerCwd);
		}

		await childrenExited(wired);

		assert.equal(starts(callerFile), 1);
		assert.equal(starts(childCwdFile), 1);
		assert.deepEqual(
			wired.map((running) => running.sessionFile),
			[callerFile, childCwdFile],
		);
	});

	void it("resume a session while an unrelated running child's folder is unreadable once its file was seen, and refuse a hard link of it", async () => {
		const dir = createTestDir();
		const starts = countStarts(dir);
		const locked = join(dir, "locked");
		mkdirSync(locked);
		const resumedFile = writeBackgroundSession(locked, "resumed");
		const freshFile = writeBackgroundSession(locked, "fresh");
		const resumedLink = join(dir, "resumed-link.jsonl");
		const freshLink = join(dir, "fresh-link.jsonl");
		linkSync(resumedFile, resumedLink);
		linkSync(freshFile, freshLink);
		const runtime = serviceRuntime(globalRunningSubagents);
		const wired: RunningSubagent[] = [];
		const resume = resumeTool(runtime, wired);
		await resume(resumedFile);
		globalRunningSubagents.set("fresh-launch", { ...wired[0], id: "fresh-launch", sessionFile: freshFile });
		chmodSync(locked, 0);

		try {
			const sessionFile = writeBackgroundSession(dir, "other");
			await resume(sessionFile);
			await assert.rejects(resume(resumedLink), /is already running with id/);
			await assert.rejects(resume(freshLink), /is already running with id fresh-launch/);
			await childrenExited(wired);

			assert.equal(starts(sessionFile), 1);
			assert.equal(starts(resumedLink) + starts(freshLink), 0);
		} finally {
			chmodSync(locked, 0o700);
		}
	});

	void it("refuse, without starting a child, while a running child's session file was never readable", async () => {
		const dir = createTestDir();
		const starts = countStarts(dir);
		const locked = join(dir, "locked");
		mkdirSync(locked);
		const unseenFile = writeBackgroundSession(locked, "unseen");
		const runtime = serviceRuntime();
		chmodSync(locked, 0);
		runtime.runningSubagents.set("unseen", {
			id: "unseen",
			name: "unseen",
			task: "t",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			startTime: 0,
			sessionFile: unseenFile,
		});

		try {
			const sessionFile = writeBackgroundSession(dir, "other");
			await assert.rejects(resumeTool(runtime, [])(sessionFile), /cannot be checked \(EACCES.*nothing was started/);
			assert.equal(starts(sessionFile), 0);
		} finally {
			chmodSync(locked, 0o700);
		}
	});

	void it("refuse a hard link of this session itself after its folder became unreadable, and an unknowable one", async () => {
		const dir = createTestDir();
		const starts = countStarts(dir);
		const locked = join(dir, "locked");
		mkdirSync(locked);
		const parentFile = writeBackgroundSession(locked, "parent");
		const parentLink = join(dir, "parent-link.jsonl");
		linkSync(parentFile, parentLink);
		const neverSeenParent = writeBackgroundSession(locked, "never-seen-parent");
		const other = writeBackgroundSession(dir, "other");
		const wired: RunningSubagent[] = [];
		await resumeTool(parentRuntime(parentFile), wired)(other);
		chmodSync(locked, 0);

		try {
			await assert.rejects(resumeTool(parentRuntime(parentFile), wired)(parentLink), /is this session itself/);
			await assert.rejects(
				resumeTool(parentRuntime(neverSeenParent), wired)(parentLink),
				/of this session itself is unknown, because that file cannot be checked/,
			);
			await childrenExited(wired);

			assert.equal(starts(parentLink), 0);
		} finally {
			chmodSync(locked, 0o700);
		}
	});

	for (const waits of [false, true]) {
		void it(`keep a child whose launch record could not be saved tracked and warn in the ${waits ? "waited" : "async"} reply`, async () => {
			const dir = createTestDir();
			const starts = countStarts(dir);
			const sessionFile = writeBackgroundSession(dir, "child");
			const runtime = serviceRuntime();
			const wired: RunningSubagent[] = [];
			const recorder = new ExtensionRecorder();
			registerSubagentResumeTool(recorder, () => true, {
				...runtime,
				wireSubagentSteerBack: (_pi, running) => wired.push(running),
				getLaunchedSubagentResult: async () => ({ content: [{ type: "text", text: "completed" }], details: {} }),
			});
			const tool = recorder.tools.get("subagent_resume");
			assert.ok(tool);
			chmodSync(sessionFile, 0o444);

			const result = await tool.execute(
				"resume-call",
				{ sessionFile, task: "Continue.", model: "provider/model" },
				undefined,
				undefined,
				toolContext({ cwd: dir, hasUI: !waits, mode: waits ? "rpc" : "tui" }),
			);

			const text = result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

			if (waits) assert.match(text, /completed/);
			await assert.rejects(
				resumeSubagentSession({ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile }, runtime),
				/is already running with id/,
			);
			await childrenExited(wired);

			assert.match(
				text,
				/Warning: Saving the launch record of this resume in .* failed after the child started \(EACCES/,
			);
			assert.doesNotMatch(text, /stopped/);
			assert.equal(wired.length, 1);
			assert.equal(runtime.runningSubagents.get(wired[0].id), wired[0]);
			assert.equal(starts(sessionFile), 1);
		});
	}

	void it("track an interactive child whose launch command failed in a terminal that could not be closed", async () => {
		const dir = createTestDir();

		const hcLog = useHerdrCoreForTest(dir, {
			FAKE_HC_SEND_EXIT: "1",
			FAKE_HC_KILL_EXIT: "1",
			FAKE_HC_KILL_KIND: "internal",
		});

		const sessionFile = writeBackgroundSession(dir, "child", dir, "interactive");
		const runtime = serviceRuntime();

		const running = await resumeSubagentSession(
			{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "go" },
			runtime,
		);

		await assert.rejects(
			resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "go" },
				runtime,
			),
			/is already running with id/,
		);

		assert.equal(running.surface, "t7");
		assert.match(
			running.startWarning ?? "",
			/closing that terminal failed too .* may run there or may never have started/,
		);
		assert.equal(runtime.runningSubagents.get(running.id), running);
		assert.equal(herdrCoreCalls(hcLog).filter((call) => call.startsWith("send ")).length, 1);
	});

	void it("free the session when an interactive launch command failed and its terminal was closed", async () => {
		const dir = createTestDir();
		const hcLog = useHerdrCoreForTest(dir, { FAKE_HC_SEND_EXIT: "1" });
		const sessionFile = writeBackgroundSession(dir, "child", dir, "interactive");
		const runtime = serviceRuntime();

		const resume = () =>
			resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "go" },
				runtime,
			);

		await assert.rejects(resume(), /send refused/);
		await assert.rejects(resume(), /send refused/);

		assert.equal(runtime.runningSubagents.size, 0);
		assert.deepEqual(
			herdrCoreCalls(hcLog)
				.filter((call) => /^(send|kill) /.test(call))
				.map((call) => call.split(" ")[0]),
			["send", "kill", "send", "kill"],
		);
	});

	void it("share starts and seen identities with a reloaded extension of the same version", async () => {
		const dir = createTestDir();
		const locked = join(dir, "locked");
		mkdirSync(locked);
		const sessionFile = writeBackgroundSession(locked, "child");
		const hardLink = join(dir, "link.jsonl");
		linkSync(sessionFile, hardLink);

		const reloaded: typeof import("../../src/resume/resume-starts.ts") = await import(
			new URL("../../src/resume/resume-starts.ts?reload=same-version", import.meta.url).href
		);

		claimResumeStart(sessionFile).release();
		const claim = reloaded.claimResumeStart(hardLink);
		chmodSync(locked, 0);

		try {
			assert.throws(() => claimResumeStart(hardLink), /already being resumed/);
			assert.deepEqual(matchSessionFile(claim.requested, sessionFile), { kind: "same" });
		} finally {
			chmodSync(locked, 0o700);
			claim.release();
		}
	});

	void it("refuse a resume from a reloaded extension while the earlier instance still starts that session's child", async () => {
		const dir = createTestDir();
		const sessionFile = writeBackgroundSession(dir, "child");

		const reloaded: { claimResumeStart: typeof claimResumeStart } = await import(
			new URL("../../src/resume/resume-starts.ts?reload=1", import.meta.url).href
		);

		const claim = claimResumeStart(sessionFile);
		assert.throws(() => reloaded.claimResumeStart(sessionFile), /already being resumed/);
		claim.release();
		reloaded.claimResumeStart(sessionFile).release();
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
								{
									requestedBy: "operator",
									hasUI: false,
									trustedProjectCwd: null,
									sessionFile: sessions[attempt.session],
									task: "go",
								},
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
							{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "again" },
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
