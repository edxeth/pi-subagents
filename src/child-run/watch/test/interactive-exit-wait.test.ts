import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, renameSync, watch as watchFolder, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { connect } from "node:net";
import {
	forgetLauncherLink,
	followLauncher,
	type LauncherState,
	openLauncherLink,
} from "../../../process/launcher-link.ts";
import type { PollResult } from "../../../mux/poll.ts";
import { writeSubagentExitSidecar } from "../../../session/exit-sidecar.ts";
import {
	afterEach,
	assert,
	createSessionFile,
	createTestDir,
	describe,
	it,
	join,
	rmSync,
} from "../../../../test/support/index.ts";
import { readChildPid, RUN_UNTIL_KILLED, startLinkedLauncher } from "../../../../test/support/linked-launcher.ts";
import { InteractiveWatchDetachedError, waitForInteractiveExit } from "../interactive-exit-wait.ts";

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
	let startFirst!: (signal: AbortSignal) => void;
	const started = new Promise<AbortSignal>((resolve) => (startFirst = resolve));

	const pollForExit = (_surface: string, signal: AbortSignal) => {
		polls.push(signal);
		startFirst(signal);

		return new Promise<PollResult>((resolve, reject) => {
			answer = resolve;
			signal.addEventListener("abort", () => reject(new Error("Aborted while waiting for subagent to finish")));
		});
	};

	return { polls, started, pollForExit, answer: (result: PollResult) => answer?.(result) };
}

type PollOptions = Parameters<NonNullable<Parameters<typeof waitForInteractiveExit>[2]["pollForExit"]>>[2];

function pollThatIgnoresAbort() {
	const calls: Array<{ signal: AbortSignal; options: PollOptions; answer: (result: PollResult) => void }> = [];
	let startFirst!: (signal: AbortSignal) => void;
	const started = new Promise<AbortSignal>((resolve) => (startFirst = resolve));

	const pollForExit = (_surface: string, signal: AbortSignal, options: PollOptions) =>
		new Promise<PollResult>((resolve) => {
			calls.push({ signal, options, answer: resolve });
			startFirst(signal);
		});

	return { calls, started, pollForExit };
}

function referencedFolderWatches() {
	return process.getActiveResourcesInfo().filter((kind) => kind === "FSEventWrap").length;
}

function launcherReaches(token: string, kind: LauncherState["kind"]) {
	return new Promise<void>((resolve) => {
		const follow = followLauncher(token, (state) => {
			if (state.kind !== kind) return;
			follow?.stop();
			resolve();
		});
	});
}

function linkedOnce(token: string) {
	return launcherReaches(token, "linked");
}

async function aborted(signal: AbortSignal) {
	if (!signal.aborted) await once(signal, "abort");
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
			linkGraceMs: 600_000,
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
		const linked = linkedOnce(launch.doneSentinelFile);
		const launched = startLinkedLauncher(link, RUN_UNTIL_KILLED);
		await linked;
		const childPid = await readChildPid(launched);

		try {
			const waiting = waitForInteractiveExit("t1", watchSignal(), launch);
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

		const fallback = await poll.started;
		const late = connect(link.socketPath);
		late.write(`${launch.doneSentinelFile}\n`);
		await aborted(fallback);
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

		const linkGraceMs = 5000;

		const waiting = waitForInteractiveExit("t1", watchSignal(), {
			...launch,
			linkGraceMs,
			pollForExit: poll.pollForExit,
		});

		const linked = linkedOnce(launch.doneSentinelFile);
		const socket = connect(link.socketPath);
		socket.write(`${launch.doneSentinelFile}\n`);
		await linked;

		t.mock.timers.tick(20 * linkGraceMs);
		assert.equal(poll.polls.length, 0, "the grace timer was cleared when the launcher linked");

		socket.end("exit 0\n");
		assert.deepEqual(await waiting, { reason: "sentinel", exitCode: 0 });
		forgetLauncherLink(launch.doneSentinelFile);
	});

	void it("keeps the child's recorded error over a status-0 done marker written before the watch began", async () => {
		const launch = makeLaunch();
		writeSubagentExitSidecar(launch.sessionFile, { type: "error", errorMessage: "provider exhausted retries" });
		writeFileSync(launch.doneSentinelFile, "__SUBAGENT_DONE_0__\n");

		const result = await waitForInteractiveExit("t1", watchSignal(), launch);

		assert.deepEqual(result, { reason: "error", exitCode: 1, errorMessage: "provider exhausted retries" });
		assert.equal(existsSync(`${launch.sessionFile}.exit`), false, "the settled record is consumed");
	});

	void it("settles on the exit record when the fallback reports a screen marker at the same time", async () => {
		const launch = makeLaunch();
		const poll = pollThatIgnoresAbort();
		const waiting = waitForInteractiveExit("t1", watchSignal(), { ...launch, pollForExit: poll.pollForExit });

		assert.equal(poll.calls.length, 1);
		writeSubagentExitSidecar(launch.sessionFile, { type: "error", errorMessage: "late error" });
		poll.calls[0]?.answer({ reason: "sentinel", exitCode: 0 });

		assert.deepEqual(await waiting, { reason: "error", exitCode: 1, errorMessage: "late error" });
	});

	void it("ignores ticks and results of a fallback poll that ended", async () => {
		const launch = makeLaunch();
		const link = openLauncherLink(launch.doneSentinelFile);
		assert.ok(link);
		const poll = pollThatIgnoresAbort();
		let ticks = 0;

		const waiting = waitForInteractiveExit("t1", watchSignal(), {
			...launch,
			linkGraceMs: 1,
			pollForExit: poll.pollForExit,
			onTick: () => {
				ticks += 1;
			},
		});

		const fallback = await poll.started;
		const late = connect(link.socketPath);
		late.write(`${launch.doneSentinelFile}\n`);
		await aborted(fallback);
		poll.calls[0]?.options.onTick?.(1);
		poll.calls[0]?.answer({ reason: "sentinel", exitCode: 0 });
		await new Promise((resolve) => setImmediate(resolve));
		late.end("exit 7\n");

		assert.deepEqual(await waiting, { reason: "sentinel", exitCode: 7 });
		assert.equal(ticks, 0, "the stopped fallback ticked nothing");
		forgetLauncherLink(launch.doneSentinelFile);
	});

	void it("sees the exit record in a session folder that replaced the watched one while the launcher stays linked", async () => {
		const launch = makeLaunch();
		const link = openLauncherLink(launch.doneSentinelFile);
		assert.ok(link);
		const linked = linkedOnce(launch.doneSentinelFile);
		const socket = connect(link.socketPath);
		socket.write(`${launch.doneSentinelFile}\n`);
		await linked;

		try {
			const waiting = waitForInteractiveExit("t1", watchSignal(), { ...launch, linkGraceMs: 600_000 });
			const folder = dirname(launch.sessionFile);
			renameSync(folder, `${folder}.retired`);
			dirs.push(`${folder}.retired`);
			mkdirSync(folder);
			writeSubagentExitSidecar(launch.sessionFile, { type: "ping", name: "child", message: "help" });

			assert.deepEqual(await waiting, { reason: "ping", exitCode: 0, ping: { name: "child", message: "help" } });
		} finally {
			socket.destroy();
			forgetLauncherLink(launch.doneSentinelFile);
		}
	});

	void it("follows a replaced session folder whose own name equals the exit record's name", async () => {
		const root = createTestDir();
		dirs.push(root);
		const folder = join(root, "s.jsonl.exit");
		mkdirSync(folder);
		const launch = { sessionFile: join(folder, "s.jsonl"), doneSentinelFile: join(root, "done.txt") };
		const link = openLauncherLink(launch.doneSentinelFile);
		assert.ok(link);
		const linked = linkedOnce(launch.doneSentinelFile);
		const socket = connect(link.socketPath);
		socket.write(`${launch.doneSentinelFile}\n`);
		await linked;

		try {
			const waiting = waitForInteractiveExit("t1", watchSignal(), { ...launch, linkGraceMs: 600_000 });
			const selfWatch = watchFolder(folder);
			const renamed = once(selfWatch, "change");
			renameSync(folder, `${folder}.retired`);
			mkdirSync(folder);
			await renamed;
			selfWatch.close();
			await new Promise((resolve) => setImmediate(resolve));
			writeSubagentExitSidecar(launch.sessionFile, { type: "ping", name: "child", message: "help" });

			assert.deepEqual(await waiting, { reason: "ping", exitCode: 0, ping: { name: "child", message: "help" } });
		} finally {
			socket.destroy();
			forgetLauncherLink(launch.doneSentinelFile);
		}
	});

	void it("reads exit records without the screen when the watched session folder disappears while the launcher is linked", async () => {
		const root = createTestDir();
		dirs.push(root);
		const folder = join(root, "sessions");
		mkdirSync(folder);
		const launch = { sessionFile: join(folder, "s.jsonl"), doneSentinelFile: join(root, "done.txt") };
		const link = openLauncherLink(launch.doneSentinelFile);
		assert.ok(link);
		const linked = linkedOnce(launch.doneSentinelFile);
		const socket = connect(link.socketPath);
		socket.write(`${launch.doneSentinelFile}\n`);
		await linked;
		const poll = recordingPoll();

		try {
			const waiting = waitForInteractiveExit("t1", watchSignal(), {
				...launch,
				linkGraceMs: 600_000,
				pollForExit: poll.pollForExit,
			});

			const rootWatch = watchFolder(root);
			const removed = once(rootWatch, "change");
			rmSync(folder, { recursive: true, force: true });
			await removed;
			rootWatch.close();
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal(poll.polls.length, 0, "no screen poll runs while the launcher is linked");

			mkdirSync(folder);
			writeSubagentExitSidecar(launch.sessionFile, { type: "done", outputTokens: 2 });

			assert.deepEqual(await waiting, { reason: "done", exitCode: 0, outputTokens: 2 });
		} finally {
			socket.destroy();
			forgetLauncherLink(launch.doneSentinelFile);
		}
	});

	void it("takes no screen marker of a fallback poll as the outcome once the launcher links", async () => {
		const launch = makeLaunch();
		const link = openLauncherLink(launch.doneSentinelFile);
		assert.ok(link);
		rmSync(dirname(launch.sessionFile), { recursive: true, force: true });
		const calls = pollThatIgnoresAbort();
		let outcome = "pending";

		const waiting = waitForInteractiveExit("t1", watchSignal(), {
			...launch,
			linkGraceMs: 600_000,
			pollForExit: calls.pollForExit,
		});

		waiting.then(
			() => (outcome = "resolved"),
			() => (outcome = "rejected"),
		);
		assert.equal(calls.calls.length, 1, "the unwatchable folder starts the screen poll before the link");

		const linked = linkedOnce(launch.doneSentinelFile);
		const socket = connect(link.socketPath);
		socket.write(`${launch.doneSentinelFile}\n`);
		await linked;

		try {
			assert.equal(calls.calls[0]?.signal.aborted, true, "the link stops the screen poll");
			calls.calls[0]?.answer({ reason: "sentinel", exitCode: 1 });
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal(outcome, "pending");

			socket.end("exit 0\n");
			assert.deepEqual(await waiting, { reason: "sentinel", exitCode: 0 });
		} finally {
			socket.destroy();
			forgetLauncherLink(launch.doneSentinelFile);
		}
	});

	void it("holds no handle that keeps the parent process alive while a linked child runs", async () => {
		const launch = makeLaunch();
		const link = openLauncherLink(launch.doneSentinelFile);
		assert.ok(link);
		const linked = linkedOnce(launch.doneSentinelFile);
		const socket = connect(link.socketPath);
		socket.write(`${launch.doneSentinelFile}\n`);
		await linked;
		socket.unref();
		const before = referencedFolderWatches();

		try {
			const waiting = waitForInteractiveExit("t1", watchSignal(), launch);
			assert.equal(referencedFolderWatches(), before, "the folder watches are unreferenced");
			writeSubagentExitSidecar(launch.sessionFile, { type: "done" });
			assert.deepEqual(await waiting, { reason: "done", exitCode: 0 });
		} finally {
			socket.destroy();
			forgetLauncherLink(launch.doneSentinelFile);
		}
	});

	void it("ends with the detached error on detach, never with what the child does next", async () => {
		const launch = makeLaunch();
		const link = openLauncherLink(launch.doneSentinelFile);
		assert.ok(link);
		const linked = linkedOnce(launch.doneSentinelFile);
		const socket = connect(link.socketPath);
		socket.write(`${launch.doneSentinelFile}\n`);
		await linked;
		const detach = new AbortController();

		const waiting = waitForInteractiveExit("t1", watchSignal(), { ...launch, detach: detach.signal });
		const rejected = assert.rejects(waiting, InteractiveWatchDetachedError);
		const closed = launcherReaches(launch.doneSentinelFile, "gone");

		detach.abort();
		writeSubagentExitSidecar(launch.sessionFile, { type: "done" });
		socket.end("exit 0\n");
		await closed;

		await rejected;
		assert.equal(existsSync(`${launch.sessionFile}.exit`), true, "the child's exit record was not taken");
		forgetLauncherLink(launch.doneSentinelFile);
	});

	void it("waits for a linked launcher instead of the done marker its closed pane's shell wrote first", async () => {
		const launch = makeLaunch();
		const link = openLauncherLink(launch.doneSentinelFile);
		assert.ok(link);
		const linked = linkedOnce(launch.doneSentinelFile);
		const socket = connect(link.socketPath);
		socket.write(`${launch.doneSentinelFile}\n`);
		await linked;

		const waiting = waitForInteractiveExit("t1", watchSignal(), { ...launch, linkGraceMs: 600_000 });
		const folderWatch = watchFolder(dirname(launch.sessionFile));
		const stateWritten = once(folderWatch, "change");
		writeFileSync(launch.doneSentinelFile, "__SUBAGENT_DONE_1__\n");
		writeFileSync(`${launch.sessionFile}.state`, "{}");
		await stateWritten;
		folderWatch.close();
		await new Promise((resolve) => setImmediate(resolve));
		writeSubagentExitSidecar(launch.sessionFile, { type: "done" });
		socket.end("exit 1\n");

		assert.deepEqual(await waiting, { reason: "done", exitCode: 0 });
		forgetLauncherLink(launch.doneSentinelFile);
	});

	void it(
		"settles on a readable exit record whose removal fails",
		{ skip: process.getuid?.() === 0 && "root ignores folder permissions" },
		async (t) => {
			const launch = makeLaunch();
			const folder = dirname(launch.sessionFile);
			writeSubagentExitSidecar(launch.sessionFile, { type: "error", errorMessage: "recorded error" });
			t.mock.method(console, "error");
			chmodSync(folder, 0o500);

			try {
				const result = await waitForInteractiveExit("t1", watchSignal(), launch);
				assert.deepEqual(result, { reason: "error", exitCode: 1, errorMessage: "recorded error" });
			} finally {
				chmodSync(folder, 0o700);
			}
		},
	);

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
