import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { formatResumedSubagentText } from "../../child-run/running-registry.ts";
import { resumeSubagentSession, type ResumeServiceRuntime } from "../resume-service.ts";
import {
	assert,
	createTestDir,
	describe,
	it,
	join,
	readFileSync,
	useOnlyExecutingFakeHerdrCore,
	useOnlyFakeHerdrCore,
	writeExecutable,
	writeFileSync,
} from "../../../test/support/index.ts";
import { isolateAmbientSpawnGrant } from "../../../test/support/ambient-spawn-grant.ts";
import { writeLaunchMetadataEntry } from "../../../test/support/child-session-records.ts";

isolateAmbientSpawnGrant();

function resumeRuntime() {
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

async function backgroundSession(dir: string) {
	const sessionFile = join(dir, "child.jsonl");
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: new Date().toISOString(), cwd: dir })}\n`,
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

	return sessionFile;
}

void describe("resuming a background child of a herdr-core parent", () => {
	void it("runs the resumed run in a terminal of its own, with its prompt as input and the terminal's output as its tails", async () => {
		const dir = createTestDir();
		const terminals = join(dir, "terminals");
		mkdirSync(terminals);
		useOnlyExecutingFakeHerdrCore(dir, terminals);
		const stdinFile = join(dir, "stdin.txt");
		const savedCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
			dir,
			"fake-pi",
			`#!/bin/sh\ncat > ${JSON.stringify(stdinFile)}\necho 'resumed output'\n`,
		);

		try {
			const running = await resumeSubagentSession(
				{
					requestedBy: "operator",
					hasUI: false,
					trustedProjectCwd: null,
					sessionFile: await backgroundSession(dir),
					task: "Continue with the follow-up.",
				},
				resumeRuntime(),
			);

			assert.equal(running.hostedTerminal, "t7");
			assert.ok(running.childProcess);
			await once(running.childProcess, "exit");

			assert.match(readFileSync(stdinFile, "utf8"), /Continue with the follow-up\./);
			assert.match(running.stdoutTail ?? "", /resumed output/);
			assert.equal(running.stderrTail, running.stdoutTail);
		} finally {
			if (savedCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = savedCommand;
		}
	});

	void it("tells the parent in the resume result when the resumed run is a plain process instead", async () => {
		const dir = createTestDir();
		useOnlyFakeHerdrCore(dir);
		const savedCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(dir, "fake-pi", "#!/bin/sh\ncat > /dev/null\n");

		try {
			const running = await resumeSubagentSession(
				{
					requestedBy: "operator",
					hasUI: false,
					trustedProjectCwd: null,
					sessionFile: await backgroundSession(dir),
					task: "Continue.",
				},
				resumeRuntime(),
			);

			assert.equal(running.hostedTerminal, undefined);
			assert.equal(running.backgroundHostFallback, "herdr-core terminal t7 reports no program pid");
			assert.equal(
				formatResumedSubagentText(running),
				'Session "resume-child" resumed. Its report arrives later as a steer message: do not poll, and do not assume its results before it appears.\n\nWarning: background sub-agent "resume-child" runs as a plain process, not in a herdr-core terminal: herdr-core terminal t7 reports no program pid. The Herdr apps do not list it under its parent.',
			);
		} finally {
			if (savedCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = savedCommand;
		}
	});
});
