import { spawn } from "node:child_process";
import { resumeSubagentSession, type ResumeServiceRuntime } from "../../src/runtime/resume-service.ts";
import { getSessionArtifactDir } from "../../src/artifact-storage.ts";

/** A neutral resume runtime whose watchers settle immediately. */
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
	writeResumeTaskArtifactForTest,
	writeSubagentLaunchMetadataEntryForTest,
} from "../support/index.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";

isolateAmbientSpawnGrant();

/** Poll an in-memory tail until it settles or the deadline passes. */
async function pollTail(
	get: () => string | undefined,
	settled: (value: string) => boolean,
): Promise<string | undefined> {
	const deadline = Date.now() + 5000;

	for (;;) {
		const value = get();

		if (value !== undefined && settled(value)) return value;

		if (Date.now() > deadline) return value;

		// oxlint-disable-next-line no-await-in-loop -- poll: each tail check must follow the previous delay so the 5s budget bounds the wait.
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

function readCapsuleFromTmuxLog(log: string): {
	cwd?: string;
	overrides: Record<string, string>;
	args: string[];
	deriveZellijPaneSurface?: boolean;
} {
	const match = log.match(/run-child\.mjs' '([^']+)'/);

	if (!match?.[1]) throw new Error("Expected resume command to invoke the capsule launcher");

	return JSON.parse(readFileSync(match[1], "utf8"));
}

void describe("subagent_resume prompt delivery", () => {
	void it("writes a direct sentinel for tmux resumes without parsing Herdr placement", async () => {
		const dir = createTestDir();
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });
		const logFile = join(dir, "tmux.log");
		writeExecutable(
			binDir,
			"tmux",
			`#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_TMUX_LOG"
case "$1" in
  new-window) printf '%%42\\n' ;;
esac
`,
		);
		const originalPath = process.env.PATH;
		const originalMux = process.env.PI_SUBAGENT_MUX;
		const originalTmux = process.env.TMUX;
		const originalTmuxLog = process.env.FAKE_TMUX_LOG;
		const originalPiCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		const originalShell = process.env.SHELL;
		process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
		process.env.PI_SUBAGENT_MUX = "tmux";
		process.env.TMUX = "fake-tmux-socket";
		process.env.FAKE_TMUX_LOG = logFile;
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
				env: "PI_SUBAGENT_HERDR_PLACEMENT=bogus",
			});

			const running = await resumeSubagentSession(
				{ sessionFile, task: "resume sentinel check" },
				createResumeRuntime(),
			);

			const log = readFileSync(logFile, "utf8");
			const commandMatch = log.match(/send-keys -t %42 -l ([\s\S]*?)\nsend-keys -t %42 Enter/);
			assert.ok(commandMatch?.[1], "expected tmux to receive a shell command");

			const shell = spawn("/bin/sh", [], {
				stdio: ["pipe", "ignore", "ignore"],
			});

			const doneSentinelFile = running.doneSentinelFile;
			assert.ok(doneSentinelFile, "the resumed child carries a done sentinel path");

			try {
				shell.stdin.write(`${commandMatch[1]}\n`);
				const sentinel = await readNonEmptyFileEventually(doneSentinelFile);
				assert.match(sentinel, /__SUBAGENT_DONE_0__/);
			} finally {
				shell.stdin.end("exit\n");
			}
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;

			if (originalMux === undefined) delete process.env.PI_SUBAGENT_MUX;
			else process.env.PI_SUBAGENT_MUX = originalMux;

			if (originalTmux === undefined) delete process.env.TMUX;
			else process.env.TMUX = originalTmux;

			if (originalTmuxLog === undefined) delete process.env.FAKE_TMUX_LOG;
			else process.env.FAKE_TMUX_LOG = originalTmuxLog;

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
		await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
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

		const running = await resumeSubagentSession({ sessionFile, task: "resume outlive check" }, createResumeRuntime());

		assert.equal(running.surface, "t7");
		const calls = herdrCoreCalls(logFile);
		assert.ok(
			calls.some((line) =>
				/^run --bg --json --no-notify --parent t1 --name pi-[a-z0-9-]+ --outlive-parent$/.test(line),
			),
			calls.join("\n"),
		);
		assert.ok(
			calls.some((call) => call.startsWith("send t7 ")),
			calls.join("\n"),
		);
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
		const artifactPath = writeResumeTaskArtifactForTest("resume-child", task, sessionFile, dir);

		assert.equal(readFileSync(artifactPath, "utf8"), task);
		assert.match(artifactPath, /child-session\/context\/resume-child-/);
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

		const artifactPath = writeResumeTaskArtifactForTest("resume-child", "safe", sessionFile, dir);

		assert.doesNotMatch(artifactPath, /\.\.\/\.\.\/evil\/session|evil\/session/);
		assert.match(artifactPath, /\.\.-\.\.-evil-session\/context\/resume-child-/);
	});

	void it("expands follow-up task placeholders when original launch opted in", async () => {
		const dir = createTestDir();
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });
		const logFile = join(dir, "tmux.log");
		writeExecutable(
			binDir,
			"tmux",
			`#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_TMUX_LOG"
case "$1" in
  new-window) printf '%%42\\n' ;;
esac
`,
		);
		process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
		process.env.PI_SUBAGENT_MUX = "tmux";
		process.env.TMUX = "fake-tmux-socket";
		process.env.FAKE_TMUX_LOG = logFile;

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
		await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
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
			{ sessionFile, task: "Follow-up marker: !`printf resume-marker`" },
			createResumeRuntime(),
		);

		const log = readFileSync(logFile, "utf8");
		const capsule = readCapsuleFromTmuxLog(log);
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
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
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
				{ sessionFile, task: "Background marker: !`printf background-marker`" },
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
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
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

			const running = await resumeSubagentSession({ sessionFile, task: "tail capture check" }, createResumeRuntime());

			await readNonEmptyFileEventually(stdinLog);

			const stdoutTail = await pollTail(
				() => running.stdoutTail,
				(value) => value.endsWith("B"),
			);

			await pollTail(
				() => running.stderrTail,
				(value) => value.length > 0,
			);
			await new Promise((resolve) => setTimeout(resolve, 200));

			// 3000 chars total (< 4000): nothing truncated, accumulation across both
			// writes preserved head-to-tail.
			assert.match(
				stdoutTail ?? "",
				/^A{2000}B{1000}$/,
				`expected accumulated stdout tail, got prefix ${JSON.stringify(stdoutTail?.slice(0, 40))}`,
			);
			// 5000 chars on stderr: only the LAST 4000 survive, so every H is gone.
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
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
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

			const running = await resumeSubagentSession({ sessionFile, task: "discard check" }, createResumeRuntime());

			// The child ran and finished (stdin consumer saw EOF), yet the parent
			// kept no output: stdio is ignored for a continue policy.
			await readNonEmptyFileEventually(stdinLog);
			await new Promise((resolve) => setTimeout(resolve, 300));
			assert.equal(running.stdoutTail, undefined);
			assert.equal(running.stderrTail, undefined);
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});

	void it("capsule for tmux resumes carries resume cwd, persisted surface title, and no zellij derivation", async () => {
		const dir = createTestDir();
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });
		const logFile = join(dir, "tmux.log");
		writeExecutable(
			binDir,
			"tmux",
			`#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_TMUX_LOG"
case "$1" in
  new-window) printf '%%42\\n' ;;
esac
`,
		);
		const originalPath = process.env.PATH;
		const originalMux = process.env.PI_SUBAGENT_MUX;
		const originalTmux = process.env.TMUX;
		const originalTmuxLog = process.env.FAKE_TMUX_LOG;
		const originalPiCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		const originalShell = process.env.SHELL;
		const originalZellijPane = process.env.ZELLIJ_PANE_ID;
		process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
		process.env.PI_SUBAGENT_MUX = "tmux";
		process.env.TMUX = "fake-tmux-socket";
		process.env.FAKE_TMUX_LOG = logFile;
		process.env.SHELL = "/bin/sh";
		process.env.ZELLIJ_PANE_ID = "%99";

		try {
			const fakePi = writeExecutable(dir, "fake-pi", "#!/bin/sh\nexit 0\n");
			process.env.PI_SUBAGENT_PI_COMMAND = fakePi;
			const sessionFile = join(dir, "child.jsonl");
			// Header deliberately lacks cwd: the task artifact must anchor at the
			// persisted resume cwd, not the parent process cwd.
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
					timestamp: new Date().toISOString(),
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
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
				{ sessionFile, task: "capsule contract probe" },
				createResumeRuntime(),
			);

			const log = readFileSync(logFile, "utf8");
			const match = log.match(/run-child\.mjs' '([^']+)'/);

			assert.ok(match?.[1], "expected resume command to invoke the capsule launcher");
			const capsule = readCapsuleFromTmuxLog(log);

			// The shell command runs at the persisted resume cwd.
			assert.equal(capsule.cwd, dir);
			// A persisted sessionTitle names the surface, not the display name.
			assert.match(log, /-n persisted-pane-title(?:\s|$)/);
			assert.doesNotMatch(log, /-n resume-child(?:\s|$)/);
			// autoExit: false must reach the child as an empty toggle, never "1".
			assert.equal(capsule.overrides.PI_SUBAGENT_AUTO_EXIT, "");
			// A tmux child must not derive its surface from the parent's zellij env.
			assert.notEqual(capsule.deriveZellijPaneSurface, true);
			// With a header-less session, the task artifact anchors at the resume cwd.
			const taskArg = capsule.args.find((arg: string) => arg.startsWith("@"));

			assert.ok(taskArg, "expected capsule argv to carry the @task artifact");
			assert.ok(
				!taskArg.startsWith(getSessionArtifactDir(process.cwd(), "child-session")),
				`artifact ${taskArg} must anchor at the resume cwd, not the parent cwd`,
			);
			assert.ok(running.surface, "tmux resume records the created surface");
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;

			if (originalMux === undefined) delete process.env.PI_SUBAGENT_MUX;
			else process.env.PI_SUBAGENT_MUX = originalMux;

			if (originalTmux === undefined) delete process.env.TMUX;
			else process.env.TMUX = originalTmux;

			if (originalTmuxLog === undefined) delete process.env.FAKE_TMUX_LOG;
			else process.env.FAKE_TMUX_LOG = originalTmuxLog;

			if (originalPiCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalPiCommand;

			if (originalShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = originalShell;

			if (originalZellijPane === undefined) delete process.env.ZELLIJ_PANE_ID;
			else process.env.ZELLIJ_PANE_ID = originalZellijPane;
		}
	});

	void it("passes follow-up task as an @artifact startup prompt instead of typing into the pane", async (t) => {
		const dir = createTestDir();
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });
		const logFile = join(dir, "tmux.log");
		writeExecutable(
			binDir,
			"tmux",
			`#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_TMUX_LOG"
case "$1" in
  new-window) printf '%%42\\n' ;;
esac
`,
		);
		process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
		process.env.PI_SUBAGENT_MUX = "tmux";
		process.env.TMUX = "fake-tmux-socket";
		process.env.FAKE_TMUX_LOG = logFile;

		// A forced-background dispatch (as under the m083 OOM mutant) must spawn
		// the inert fake, never the argv[1] test-file fallback.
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

		await resumeSubagentSession({ sessionFile, task: "follow up\nwith newline" }, createResumeRuntime());

		const log = readFileSync(logFile, "utf8");
		const capsule = readCapsuleFromTmuxLog(log);

		const taskArg = capsule.args.find(
			(arg: string) => arg.startsWith("@") && arg.includes("child-session") && arg.includes("resume-child"),
		);

		assert.ok(taskArg, "expected capsule argv to carry the @task artifact");
		assert.doesNotMatch(log, /send-keys -t %42 -l follow up/);
		assert.doesNotMatch(log, /PI_SUBAGENT_[A-Z_]+=/, "typed command must not carry env material");
	});

	void it("names the tmux surface after the display name when no sessionTitle is persisted", async () => {
		const dir = createTestDir();
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });
		const logFile = join(dir, "tmux.log");
		writeExecutable(
			binDir,
			"tmux",
			`#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_TMUX_LOG"
case "$1" in
  new-window) printf '%%42\\n' ;;
esac
`,
		);
		const originalPath = process.env.PATH;
		const originalMux = process.env.PI_SUBAGENT_MUX;
		const originalTmux = process.env.TMUX;
		const originalTmuxLog = process.env.FAKE_TMUX_LOG;
		const originalPiCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		const originalShell = process.env.SHELL;
		const originalZellijPane = process.env.ZELLIJ_PANE_ID;
		process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
		process.env.PI_SUBAGENT_MUX = "tmux";
		process.env.TMUX = "fake-tmux-socket";
		process.env.FAKE_TMUX_LOG = logFile;
		process.env.SHELL = "/bin/sh";
		delete process.env.ZELLIJ_PANE_ID;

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
			// Metadata carries no sessionTitle: the surface naming must fall back
			// to the persisted display name.
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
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

			const running = await resumeSubagentSession({ sessionFile, task: "display-name probe" }, createResumeRuntime());

			const log = readFileSync(logFile, "utf8");
			// Without a persisted sessionTitle, the window is named after the
			// display name, never left unnamed.
			assert.match(log, /-n resume-child(?:\s|$)/);
			assert.ok(running.surface, "tmux resume records the created surface");
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;

			if (originalMux === undefined) delete process.env.PI_SUBAGENT_MUX;
			else process.env.PI_SUBAGENT_MUX = originalMux;

			if (originalTmux === undefined) delete process.env.TMUX;
			else process.env.TMUX = originalTmux;

			if (originalTmuxLog === undefined) delete process.env.FAKE_TMUX_LOG;
			else process.env.FAKE_TMUX_LOG = originalTmuxLog;

			if (originalPiCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalPiCommand;

			if (originalShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = originalShell;

			if (originalZellijPane === undefined) delete process.env.ZELLIJ_PANE_ID;
			else process.env.ZELLIJ_PANE_ID = originalZellijPane;
		}
	});

	void it("anchors the @task artifact at the persisted resume cwd when it differs from the parent cwd", async () => {
		const dir = createTestDir();
		// The fixture dir owns its artifact project root, so the resume cwd's
		// project name differs from the parent process cwd's project name and the
		// @task path can separate the two anchors.
		mkdirSync(join(dir, ".git"), { recursive: true });
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });
		const logFile = join(dir, "tmux.log");
		writeExecutable(
			binDir,
			"tmux",
			`#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_TMUX_LOG"
case "$1" in
  new-window) printf '%%42\\n' ;;
esac
`,
		);
		const originalPath = process.env.PATH;
		const originalMux = process.env.PI_SUBAGENT_MUX;
		const originalTmux = process.env.TMUX;
		const originalTmuxLog = process.env.FAKE_TMUX_LOG;
		const originalPiCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		const originalShell = process.env.SHELL;
		const originalZellijPane = process.env.ZELLIJ_PANE_ID;
		process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
		process.env.PI_SUBAGENT_MUX = "tmux";
		process.env.TMUX = "fake-tmux-socket";
		process.env.FAKE_TMUX_LOG = logFile;
		process.env.SHELL = "/bin/sh";
		delete process.env.ZELLIJ_PANE_ID;

		try {
			process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(dir, "fake-pi", "#!/bin/sh\nexit 0\n");
			const sessionFile = join(dir, "child.jsonl");
			// Header deliberately lacks cwd: with a persisted resume cwd present,
			// the task artifact must anchor at the resume cwd, not process.cwd().
			writeFileSync(
				sessionFile,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-session",
					timestamp: new Date().toISOString(),
				}) + "\n",
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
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
				{ sessionFile, task: "resume cwd anchor probe" },
				createResumeRuntime(),
			);

			const log = readFileSync(logFile, "utf8");
			const capsule = readCapsuleFromTmuxLog(log);
			const taskArg = capsule.args.find((arg: string) => arg.startsWith("@"));

			assert.ok(taskArg, "expected capsule argv to carry the @task artifact");
			assert.ok(
				taskArg.startsWith(`@${getSessionArtifactDir(dir, "child-session")}`),
				`artifact ${taskArg} must anchor at the persisted resume cwd`,
			);
			assert.ok(
				!taskArg.startsWith(`@${getSessionArtifactDir(process.cwd(), "child-session")}`),
				`artifact ${taskArg} must not anchor at the parent process cwd`,
			);
			assert.equal(capsule.cwd, dir);
			assert.ok(running.surface, "tmux resume records the created surface");
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;

			if (originalMux === undefined) delete process.env.PI_SUBAGENT_MUX;
			else process.env.PI_SUBAGENT_MUX = originalMux;

			if (originalTmux === undefined) delete process.env.TMUX;
			else process.env.TMUX = originalTmux;

			if (originalTmuxLog === undefined) delete process.env.FAKE_TMUX_LOG;
			else process.env.FAKE_TMUX_LOG = originalTmuxLog;

			if (originalPiCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalPiCommand;

			if (originalShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = originalShell;

			if (originalZellijPane === undefined) delete process.env.ZELLIJ_PANE_ID;
			else process.env.ZELLIJ_PANE_ID = originalZellijPane;
		}
	});
});
