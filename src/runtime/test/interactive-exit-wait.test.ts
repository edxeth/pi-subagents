import { writeFileSync } from "node:fs";
import { connect } from "node:net";
import { forgetLauncherLink, followLauncher, openLauncherLink } from "../../launch/launcher-link.ts";
import type { PollResult } from "../../mux/poll.ts";
import { writeSubagentExitSidecar } from "../../session/exit-sidecar.ts";
import {
	afterEach,
	assert,
	createSessionFile,
	createTestDir,
	describe,
	it,
	join,
	rmSync,
	waitUntil,
} from "../../../test/support/index.ts";
import { readChildPid, RUN_UNTIL_KILLED, startLinkedLauncher } from "../../../test/support/linked-launcher.ts";
import { LAUNCHER_LINK_GRACE_MS, waitForInteractiveExit } from "../interactive-exit-wait.ts";

const dirs: string[] = [];

const watches: AbortController[] = [];

function watchSignal() {
	const controller = new AbortController();
	watches.push(controller);

	return controller.signal;
}

function makeLaunch() {
	const dir = createTestDir();
	dirs.push(dir);

	return {
		sessionFile: createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]),
		doneSentinelFile: join(dir, "done.txt"),
	};
}

function recordingPoll() {
	const polls: AbortSignal[] = [];
	let answer: ((result: PollResult) => void) | undefined;

	const pollForExit = (_surface: string, signal: AbortSignal) => {
		polls.push(signal);

		return new Promise<PollResult>((resolve, reject) => {
			answer = resolve;
			signal.addEventListener("abort", () => reject(new Error("Aborted while waiting for subagent to finish")));
		});
	};

	return { polls, pollForExit, answer: (result: PollResult) => answer?.(result) };
}

function linkedOnce(token: string) {
	return new Promise<void>((resolve) => {
		const follow = followLauncher(token, (state) => {
			if (state.kind !== "linked") return;
			follow?.stop();
			resolve();
		});
	});
}

void describe("interactive exit wait", () => {
	afterEach(() => {
		for (const watch of watches.splice(0)) watch.abort();

		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("ends on the exit record the child writes after the wait began, without polling", async () => {
		const launch = makeLaunch();
		openLauncherLink(launch.doneSentinelFile);
		const poll = recordingPoll();

		const waiting = waitForInteractiveExit("t1", watchSignal(), {
			...launch,
			linkGraceMs: 600_000,
			pollForExit: poll.pollForExit,
		});

		await new Promise((resolve) => setImmediate(resolve));
		writeSubagentExitSidecar(launch.sessionFile, { type: "done", outputTokens: 3 });

		assert.deepEqual(await waiting, { reason: "done", exitCode: 0, outputTokens: 3 });
		assert.equal(poll.polls.length, 0, "no screen poll ran");
		forgetLauncherLink(launch.doneSentinelFile);
	});

	void it("ends with the exit status the launcher reports when its child exits", async () => {
		const launch = makeLaunch();
		const link = openLauncherLink(launch.doneSentinelFile);
		const poll = recordingPoll();

		const waiting = waitForInteractiveExit("t1", watchSignal(), {
			...launch,
			pollForExit: poll.pollForExit,
		});

		const launched = startLinkedLauncher(link, "process.exit(5);");

		assert.deepEqual(await waiting, { reason: "sentinel", exitCode: 5 });
		assert.equal(poll.polls.length, 0, "no screen poll ran");
		await launched.exited;
		forgetLauncherLink(launch.doneSentinelFile);
	});

	void it("reports a launcher that died without an exit status as an error, as when its pane is killed", async () => {
		const launch = makeLaunch();
		const link = openLauncherLink(launch.doneSentinelFile);
		const launched = startLinkedLauncher(link, RUN_UNTIL_KILLED);
		const childPid = await readChildPid(launched);

		try {
			const waiting = waitForInteractiveExit("t1", watchSignal(), launch);
			const follow = followLauncher(launch.doneSentinelFile, () => {});
			await waitUntil(() => follow?.state().kind === "linked", "the launcher to link", 10_000);
			follow?.stop();
			launched.launcher.kill("SIGKILL");

			assert.deepEqual(await waiting, {
				reason: "error",
				exitCode: 1,
				errorMessage: "Interactive child process exited without a completion signal.",
			});
		} finally {
			process.kill(childPid, "SIGKILL");
			forgetLauncherLink(launch.doneSentinelFile);
		}
	});

	void it("reads the done sentinel the shell writes when the launcher never started", async () => {
		const launch = makeLaunch();
		openLauncherLink(launch.doneSentinelFile);
		const poll = recordingPoll();

		const waiting = waitForInteractiveExit("t1", watchSignal(), {
			...launch,
			linkGraceMs: 600_000,
			pollForExit: poll.pollForExit,
		});

		await new Promise((resolve) => setImmediate(resolve));
		writeFileSync(launch.doneSentinelFile, "__SUBAGENT_DONE_127__\n");

		assert.deepEqual(await waiting, { reason: "sentinel", exitCode: 127 });
		assert.equal(poll.polls.length, 0, "no screen poll ran");
		forgetLauncherLink(launch.doneSentinelFile);
	});

	void it("polls the screen when the launcher has not linked in time, and stops once it links", async () => {
		const launch = makeLaunch();
		const link = openLauncherLink(launch.doneSentinelFile);
		assert.ok(link);
		const poll = recordingPoll();

		const waiting = waitForInteractiveExit("t1", watchSignal(), {
			...launch,
			linkGraceMs: 1,
			pollForExit: poll.pollForExit,
		});

		await waitUntil(() => poll.polls.length === 1, "the fallback poll", 10_000);
		const late = connect(link.socketPath);
		late.write(`${launch.doneSentinelFile}\n`);
		await waitUntil(() => poll.polls[0]?.aborted ?? false, "the fallback poll to stop", 10_000);
		late.end("exit 0\n");

		assert.deepEqual(await waiting, { reason: "sentinel", exitCode: 0 });
		assert.equal(poll.polls.length, 1);
		forgetLauncherLink(launch.doneSentinelFile);
	});

	void it("polls the screen from the start for a launch without a link", async () => {
		const launch = makeLaunch();
		const poll = recordingPoll();

		const waiting = waitForInteractiveExit("t1", watchSignal(), {
			...launch,
			pollForExit: poll.pollForExit,
		});

		assert.equal(poll.polls.length, 1);
		poll.answer({ reason: "sentinel", exitCode: 0 });

		assert.deepEqual(await waiting, { reason: "sentinel", exitCode: 0 });
	});

	void it("arms no timer while a linked child runs", async (t) => {
		const launch = makeLaunch();
		const link = openLauncherLink(launch.doneSentinelFile);
		assert.ok(link);
		const poll = recordingPoll();
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

		const waiting = waitForInteractiveExit("t1", watchSignal(), {
			...launch,
			pollForExit: poll.pollForExit,
		});

		const linked = linkedOnce(launch.doneSentinelFile);
		const socket = connect(link.socketPath);
		socket.write(`${launch.doneSentinelFile}\n`);
		await linked;

		t.mock.timers.tick(LAUNCHER_LINK_GRACE_MS * 20);
		assert.equal(poll.polls.length, 0, "the grace timer was cleared when the launcher linked");

		socket.end("exit 0\n");
		assert.deepEqual(await waiting, { reason: "sentinel", exitCode: 0 });
		forgetLauncherLink(launch.doneSentinelFile);
	});

	void it("rejects when the watch is aborted", async () => {
		const launch = makeLaunch();
		openLauncherLink(launch.doneSentinelFile);
		const controller = new AbortController();
		const waiting = waitForInteractiveExit("t1", controller.signal, launch);

		controller.abort();

		await assert.rejects(waiting, /Aborted while waiting for subagent to finish/);
		forgetLauncherLink(launch.doneSentinelFile);
	});
});
