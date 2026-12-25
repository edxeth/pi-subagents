import { spawn } from "node:child_process";
import { once } from "node:events";
import { resumeSubagentSession, type ResumeServiceRuntime } from "../../src/resume/resume-service.ts";
import { getSessionCacheDir } from "../../src/cache-paths.ts";
import type { RunningSubagent } from "../../src/types.ts";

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

import {
	assert,
	createTestDir,
	describe,
	herdrCoreCalls,
	it,
	join,
	mkdirSync,
	readFileSync,
	readNonEmptyFileEventually,
	writeExecutable,
	useOnlyFakeHerdrCore,
	writeFileSync,
	sentHerdrCoreCommand,
	HERDR_CORE_APP_LABELS,
} from "../support/index.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { writeResumeTaskArtifact } from "../../src/launch/prompt-artifacts.ts";
import { writeLaunchMetadataEntry } from "../support/child-session-records.ts";

isolateAmbientSpawnGrant();

async function pollTail(get: () => string | undefined, settled: (value: string) => boolean) {
	const deadline = Date.now() + 5000;

	for (;;) {
		const value = get();

		if (value !== undefined && settled(value)) return value;

		if (Date.now() > deadline) return value;

		// oxlint-disable-next-line no-await-in-loop -- poll: each tail check must follow the previous delay so the 5s budget bounds the wait.
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

async function childClosed(running: RunningSubagent) {
	const child = running.childProcess;
	assert.ok(child, "the resume started a child process");
	const exited = child.exitCode !== null || child.signalCode !== null;
	const streamsClosed = [child.stdout, child.stderr].every((stream) => stream === null || stream.destroyed);

	if (exited && streamsClosed) return;
	child.ref();
	await once(child, "close");
}

function readResumeCapsule(logFile: string) {
	const match = sentHerdrCoreCommand(logFile).match(/run-child\.mjs' '([^']+)'/);

	if (!match?.[1]) throw new Error("Expected resume command to invoke the capsule launcher");

	return JSON.parse(readFileSync(match[1], "utf8"));
}

function childRun(logFile: string) {
	return herdrCoreCalls(logFile).find((line) => line.startsWith("run ")) ?? "";
}

void describe("subagent_resume prompt delivery", () => {
	void it("writes a direct sentinel for interactive resumes", async () => {
		const dir = createTestDir();
		const logFile = useOnlyFakeHerdrCore(dir);
		const originalPiCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		const originalShell = process.env.SHELL;
		process.env.SHELL = "/bin/sh";

		try {
			const fakePi = writeExecutable(dir, "fake-pi", "#!/bin/sh\nexit 0\n");
			process.env.PI_SUBAGENT_PI_COMMAND = fakePi;
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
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

			const running = await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "resume sentinel check" },
				createResumeRuntime(),
			);

			const command = sentHerdrCoreCommand(logFile);

			const shell = spawn("/bin/sh", [], {
				stdio: ["pipe", "ignore", "ignore"],
			});

			const doneSentinelFile = running.doneSentinelFile;
			assert.ok(doneSentinelFile, "the resumed child carries a done sentinel path");

			try {
				shell.stdin.write(`${command}\n`);
				const sentinel = await readNonEmptyFileEventually(doneSentinelFile);
				assert.match(sentinel, /__SUBAGENT_DONE_0__/);
			} finally {
				shell.stdin.end("exit\n");
			}
		} finally {
			if (originalPiCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalPiCommand;

			if (originalShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = originalShell;
		}
	});

	void it("resumes a continue child in a herdr-core terminal that outlives its parent", async () => {
		const dir = createTestDir();
		const logFile = useOnlyFakeHerdrCore(dir);
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(dir, "fake-pi", "#!/bin/sh\nexit 0\n");
		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: "child-session", timestamp: new Date().toISOString(), cwd: dir })}\n`,
		);
		await writeLaunchMetadataEntry(sessionFile, {
			version: 1,
			timestamp: new Date().toISOString(),
			name: "resume-child",
			agent: "scout",
			mode: "interactive",
			sessionMode: "fork",
			autoExit: true,
			parentClosePolicy: "continue",
			blocking: false,
			async: true,
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: dir,
			cwd: dir,
			boundarySystemPrompt: false,
		});

		const running = await resumeSubagentSession(
			{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "resume outlive check" },
			createResumeRuntime(),
		);

		assert.equal(running.surface, "t7");
		const calls = herdrCoreCalls(logFile);
		assert.ok(
			calls.some((line) =>
				/^run --bg --json --no-notify --parent t1 --name pi-[a-z0-9-]+ --outlive-parent --label pi-subagents\.child\.v1=1$/.test(
					line,
				),
			),
			calls.join("\n"),
		);
		assert.ok(
			calls.some((call) => call.startsWith("send t7 ")),
			calls.join("\n"),
		);
	});

	void it("resumes a grouped child into a shared tab owned by the resuming parent session", async () => {
		const dir = createTestDir();
		const logFile = useOnlyFakeHerdrCore(dir);
		process.env.FAKE_HC_LABELS = HERDR_CORE_APP_LABELS;
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(dir, "fake-pi", "#!/bin/sh\nexit 0\n");
		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: "child-session", timestamp: new Date().toISOString(), cwd: dir })}\n`,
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
			herdrPlacementPolicy: "grouped",
		});

		const running = await resumeSubagentSession(
			{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "resume grouped check" },
			{
				...createResumeRuntime(),
				getParentSession: () => ({ sessionId: "resuming-parent", sessionFile: undefined, sessionTitle: "Release" }),
			},
		);

		assert.match(childRun(logFile), / --label herdr\.space=spa1 --label herdr\.tab=pi-subagents-[0-9a-f]{12}$/);
		assert.deepEqual(running.surfaceOwner, { sessionId: "resuming-parent", title: "Release" });
		assert.equal(running.herdrPlacementPolicy, "grouped");
	});

	void it("writes follow-up text to a resume artifact without trimming user content", () => {
		const dir = createTestDir();
		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(
			sessionFile,
			JSON.stringify({
				type: "session",
				version: 3,
				id: "child-session",
				timestamp: new Date().toISOString(),
				cwd: dir,
			}) + "\n",
		);

		const task = "  preserve leading space\n\nand trailing space  \n";
		const artifactPath = writeResumeTaskArtifact("resume-child", task, sessionFile, dir);

		assert.equal(readFileSync(artifactPath, "utf8"), task);
		assert.match(artifactPath, /child-session\/prompts\/resume-child-/);
	});

	void it("sanitizes resumed session ids before using them in artifact paths", () => {
		const dir = createTestDir();
		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(
			sessionFile,
			JSON.stringify({
				type: "session",
				version: 3,
				id: "../../evil/session",
				timestamp: new Date().toISOString(),
				cwd: dir,
			}) + "\n",
		);

		const artifactPath = writeResumeTaskArtifact("resume-child", "safe", sessionFile, dir);

		assert.doesNotMatch(artifactPath, /\.\.\/\.\.\/evil\/session|evil\/session/);
		assert.match(artifactPath, /\.\.-\.\.-evil-session\/prompts\/resume-child-/);
	});

	void it("expands follow-up task placeholders when original launch opted in", async () => {
		const dir = createTestDir();
		const logFile = useOnlyFakeHerdrCore(dir);

		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(
			sessionFile,
			JSON.stringify({
				type: "session",
				version: 3,
				id: "child-session",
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
			async: true,
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: dir,
			cwd: dir,
			boundarySystemPrompt: false,
			taskExpansion: "shell",
		});

		await resumeSubagentSession(
			{
				requestedBy: "operator",
				hasUI: false,
				trustedProjectCwd: null,
				sessionFile,
				task: "Follow-up marker: !`printf resume-marker`",
			},
			createResumeRuntime(),
		);

		const capsule = readResumeCapsule(logFile);
		const taskArg = capsule.args.find((arg: string) => arg.startsWith("@"));
		assert.ok(taskArg, "expected capsule argv to carry the @task artifact");
		const artifact = readFileSync(taskArg.slice(1), "utf8");
		assert.match(artifact, /Follow-up marker: resume-marker/);
		assert.doesNotMatch(artifact, /!`printf resume-marker`/);
	});

	void it("expands follow-up task placeholders for background resumes", async () => {
		const dir = createTestDir();
		const stdinLog = join(dir, "stdin.log");

		const bin = writeExecutable(
			dir,
			"capture-pi",
			`#!/usr/bin/env bash
cat > '${stdinLog}'
`,
		);

		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeLaunchMetadataEntry(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				agent: "scout",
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
				taskExpansion: "shell",
			});

			await resumeSubagentSession(
				{
					requestedBy: "operator",
					hasUI: false,
					trustedProjectCwd: null,
					sessionFile,
					task: "Background marker: !`printf background-marker`",
				},
				createResumeRuntime(),
			);

			const stdin = await readNonEmptyFileEventually(stdinLog);
			assert.match(stdin, /Background marker: background-marker/);
			assert.doesNotMatch(stdin, /!`printf background-marker`/);
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});

	void it("keeps bounded tails of background child output, truncating to the LAST 4000 chars", async () => {
		const dir = createTestDir();
		const stdinLog = join(dir, "stdin.log");

		const bin = writeExecutable(
			dir,
			"capture-pi",
			`#!/usr/bin/env bash
cat > '${stdinLog}'
awk 'BEGIN{for(i=0;i<2000;i++)printf "A"}'
sleep 0.15
awk 'BEGIN{for(i=0;i<1000;i++)printf "B"}'
awk 'BEGIN{for(i=0;i<1000;i++)printf "H"; for(i=0;i<4000;i++)printf "T"}' 1>&2
`,
		);

		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeLaunchMetadataEntry(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				agent: "scout",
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
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "tail capture check" },
				createResumeRuntime(),
			);

			await readNonEmptyFileEventually(stdinLog);

			const stdoutTail = await pollTail(
				() => running.stdoutTail,
				(value) => value.endsWith("B"),
			);

			await childClosed(running);

			assert.match(
				stdoutTail ?? "",
				/^A{2000}B{1000}$/,
				`expected accumulated stdout tail, got prefix ${JSON.stringify(stdoutTail?.slice(0, 40))}`,
			);
			assert.equal(running.stderrTail, "T".repeat(4000));
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});

	void it("discards background child output when parentClosePolicy is continue", async () => {
		const dir = createTestDir();
		const stdinLog = join(dir, "stdin.log");

		const bin = writeExecutable(
			dir,
			"capture-pi",
			`#!/usr/bin/env bash
printf 'NOISE-MARKER\n'
printf 'NOISE-MARKER\n' 1>&2
cat > '${stdinLog}'
`,
		);

		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;

		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}) + "\n",
			);
			await writeLaunchMetadataEntry(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				agent: "scout",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				parentClosePolicy: "continue",
				async: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
			});

			const running = await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "discard check" },
				createResumeRuntime(),
			);

			await readNonEmptyFileEventually(stdinLog);
			await childClosed(running);
			assert.equal(running.stdoutTail, undefined);
			assert.equal(running.stderrTail, undefined);
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});

	void it("capsule for interactive resumes carries resume cwd and persisted surface title", async () => {
		const dir = createTestDir();
		const logFile = useOnlyFakeHerdrCore(dir);
		const originalPiCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		const originalShell = process.env.SHELL;
		process.env.SHELL = "/bin/sh";

		try {
			const fakePi = writeExecutable(dir, "fake-pi", "#!/bin/sh\nexit 0\n");
			process.env.PI_SUBAGENT_PI_COMMAND = fakePi;
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
					timestamp: new Date().toISOString(),
				}) + "\n",
			);
			await writeLaunchMetadataEntry(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				agent: "scout",
				mode: "interactive",
				sessionMode: "fork",
				autoExit: false,
				sessionTitle: "persisted-pane-title",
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

			const running = await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "capsule contract probe" },
				createResumeRuntime(),
			);

			const capsule = readResumeCapsule(logFile);

			assert.equal(capsule.cwd, dir);
			assert.match(childRun(logFile), / --name pi-persisted-pane-title-[0-9a-f]{6}(?:\s|$)/);
			assert.equal(capsule.overrides.PI_SUBAGENT_AUTO_EXIT, "");
			assert.equal(capsule.overrides.PI_SUBAGENT_SURFACE, "t7");
			assert.equal(running.surface, "t7", "the resume records the created surface");
		} finally {
			if (originalPiCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalPiCommand;

			if (originalShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = originalShell;
		}
	});

	void it("passes follow-up task as an @artifact startup prompt instead of typing into the pane", async (t) => {
		const dir = createTestDir();
		const logFile = useOnlyFakeHerdrCore(dir);

		const originalPiCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(dir, "fake-pi", "#!/bin/sh\nexit 0\n");
		t.after(() => {
			if (originalPiCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalPiCommand;
		});

		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(
			sessionFile,
			JSON.stringify({
				type: "session",
				version: 3,
				id: "child-session",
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

		await resumeSubagentSession(
			{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "follow up\nwith newline" },
			createResumeRuntime(),
		);

		const capsule = readResumeCapsule(logFile);

		const sent = herdrCoreCalls(logFile)
			.filter((line) => line.startsWith("send "))
			.join("\n");

		const taskArg = capsule.args.find(
			(arg: string) => arg.startsWith("@") && arg.includes("child-session") && arg.includes("resume-child"),
		);

		assert.ok(taskArg, "expected capsule argv to carry the @task artifact");
		assert.doesNotMatch(sent, /follow up/);
		assert.doesNotMatch(
			sentHerdrCoreCommand(logFile),
			/PI_SUBAGENT_[A-Z_]+=/,
			"typed command must not carry env material",
		);
	});

	void it("names the child terminal after the display name when no sessionTitle is persisted", async () => {
		const dir = createTestDir();
		const logFile = useOnlyFakeHerdrCore(dir);
		const originalPiCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		const originalShell = process.env.SHELL;
		process.env.SHELL = "/bin/sh";

		try {
			process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(dir, "fake-pi", "#!/bin/sh\nexit 0\n");
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
					timestamp: new Date().toISOString(),
				}) + "\n",
			);
			await writeLaunchMetadataEntry(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				agent: "scout",
				mode: "interactive",
				sessionMode: "fork",
				autoExit: false,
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

			const running = await resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "display-name probe" },
				createResumeRuntime(),
			);

			assert.match(childRun(logFile), / --name pi-resume-child-[0-9a-f]{6}(?:\s|$)/);
			assert.equal(running.surface, "t7", "the resume records the created surface");
		} finally {
			if (originalPiCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalPiCommand;

			if (originalShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = originalShell;
		}
	});

	void it("anchors the @task artifact at the persisted resume cwd when it differs from the parent cwd", async () => {
		const dir = createTestDir();
		mkdirSync(join(dir, ".git"), { recursive: true });
		const logFile = useOnlyFakeHerdrCore(dir);
		const originalPiCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		const originalShell = process.env.SHELL;
		process.env.SHELL = "/bin/sh";

		try {
			process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(dir, "fake-pi", "#!/bin/sh\nexit 0\n");
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
					timestamp: new Date().toISOString(),
				}) + "\n",
			);
			await writeLaunchMetadataEntry(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resume-child",
				agent: "scout",
				mode: "interactive",
				sessionMode: "fork",
				autoExit: false,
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

			const running = await resumeSubagentSession(
				{
					requestedBy: "operator",
					hasUI: false,
					trustedProjectCwd: null,
					sessionFile,
					task: "resume cwd anchor probe",
				},
				createResumeRuntime(),
			);

			const capsule = readResumeCapsule(logFile);
			const taskArg = capsule.args.find((arg: string) => arg.startsWith("@"));

			assert.ok(taskArg, "expected capsule argv to carry the @task artifact");
			assert.ok(
				taskArg.startsWith(`@${getSessionCacheDir(dir, "child-session")}`),
				`artifact ${taskArg} must anchor at the persisted resume cwd`,
			);
			assert.ok(
				!taskArg.startsWith(`@${getSessionCacheDir(process.cwd(), "child-session")}`),
				`artifact ${taskArg} must not anchor at the parent process cwd`,
			);
			assert.equal(capsule.cwd, dir);
			assert.equal(running.surface, "t7", "the resume records the created surface");
		} finally {
			if (originalPiCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalPiCommand;

			if (originalShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = originalShell;
		}
	});
});
