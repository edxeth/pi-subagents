import { stopRunningSubagent } from "../../src/child-run/stop-running.ts";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { after, afterEach, describe, it, type TestContext } from "node:test";
import type { JsonObject } from "../../src/session/session-json.ts";
import { adoptVerifiedRuns } from "../../src/vf/run/adopt.ts";
import { waitForSubagent } from "../../src/child-run/wait-result.ts";
import {
	acceptedOperatorStop,
	cancelVerifiedRun,
	requestVerifiedRunCancel,
	respawnVerifiedSupervisor,
	verifiedRunsBaseDir,
} from "../../src/vf/run/client.ts";
import { acquireVerifiedRunDeliveryLease, writeVerifiedRunDeliveryReceipt } from "../../src/vf/run/run-leases.ts";
import { resolveAuthorizedRecipients } from "../../src/vf/run/run-recipients.ts";
import {
	readVerifiedRunManifest,
	verifiedRunFilePaths,
	verifiedRunResultGeneration,
	writeVerifiedRunManifest,
} from "../../src/vf/run/types.ts";
import {
	getLiveSlotCount,
	getSpawnWidthLimit,
	initializeSpawnWidthForSession,
	tryAcquireSlots,
} from "../../src/child-run/spawn-width.ts";
import { moduleEvaluation, runningSubagents } from "../../src/child-run/state.ts";
import { isPidAlive } from "../../src/process/pid-liveness.ts";
import { recordingParent } from "../support/parent-messages.ts";
import { assert, createTestDir, waitUntil } from "../support/index.ts";
import {
	buildSupervisedRun,
	holdAttempts,
	RUN_TIMEOUT,
	setupVerifiedRunFixture as setupFixture,
	storedHandedBackManifest,
	storedLegacyManifest,
	storedLiveManifest,
	waitForVerifiedRunState as waitForState,
	writeStoredVerifiedRun,
} from "../support/verified-runs.ts";
import { isolateGitForSuite } from "../support/git-repository.ts";
import { killFixtureGroups, startSleeperGroup } from "../support/process-groups.ts";
import { ADOPTION_SESSION_ID, adoptionManifest } from "../support/verified-run-adoption.ts";
import { resetRuntimeSlots } from "../support/runtime-slots.ts";
import { resetSubagentState } from "../support/running-subagents.ts";

const STORED_RUN_ID = "vf-stored-delivery";

const CONFIRM_POLL_MS = 150;

let fixtureRoot = "";

after(() => killFixtureGroups());

afterEach(() => {
	resetSubagentState();
	resetRuntimeSlots("spawnWidth");

	if (fixtureRoot) {
		rmSync(fixtureRoot, { recursive: true, force: true });
		fixtureRoot = "";
	}
});

function projectFolder(parent = createTestDir()) {
	const repo = join(parent, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });

	return repo;
}

function storeFinishedRun(authorizedRecipients = ["session-origin"]) {
	const repo = projectFolder();
	process.env.PI_SUBAGENT_CACHE_DIR = createTestDir();
	const finished = storedHandedBackManifest(STORED_RUN_ID, repo, authorizedRecipients);
	const runDir = writeStoredVerifiedRun(verifiedRunsBaseDir(repo), STORED_RUN_ID, finished);

	return { repo, runDir, finished, paths: verifiedRunFilePaths(runDir) };
}

function storeLiveRun(supervisorPid = process.pid) {
	const run = storeFinishedRun();
	writeVerifiedRunManifest(run.runDir, storedLiveManifest(run.finished, supervisorPid));

	return run;
}

function writeDeliveryLease(runDir: string, pid: number) {
	const lease = {
		sessionId: "session-origin",
		pid,
		generation: 1,
		deliveryId: `${STORED_RUN_ID}-g1`,
		acquiredAt: new Date().toISOString(),
	};

	writeFileSync(verifiedRunFilePaths(runDir).deliveryLease, `${JSON.stringify(lease)}\n`);
}

async function adoptOne(pi: ReturnType<typeof recordingParent>["pi"], repo: string, sessionId: string) {
	const outcomes = await adoptVerifiedRuns(pi, repo, { sessionId });
	assert.equal(outcomes.length, 1, "the project has one run");

	return outcomes[0].action;
}

function watchedRun(runDir: string) {
	const running = [...runningSubagents.values()].find((entry) => entry.verifiedRunDir === runDir);
	assert.ok(running?.completionPromise, "the run is registered with a watcher");

	return { running, ended: running.completionPromise };
}

async function stopWatching() {
	const watchers = [...runningSubagents.values()].flatMap((running) =>
		running.completionPromise ? [running.completionPromise] : [],
	);

	moduleEvaluation.polls.abort();

	return Promise.all(watchers);
}

async function passConfirmPolls(t: TestContext, polls: number) {
	if (polls === 0) return;
	t.mock.timers.tick(CONFIRM_POLL_MS);
	await new Promise((resolve) => setImmediate(resolve));

	return passConfirmPolls(t, polls - 1);
}

void describe("verified fan-out reattach", () => {
	isolateGitForSuite();

	void it("still delivers a finished run whose manifest timestamp is corrupt", async () => {
		const { repo, runDir, finished } = storeFinishedRun();
		writeFileSync(verifiedRunFilePaths(runDir).manifest, JSON.stringify({ ...finished, createdAt: "not-a-date" }));
		const { pi, sent } = recordingParent();

		assert.equal(await adoptOne(pi, repo, "session-origin"), "delivered");
		assert.equal(sent.length, 1);
		assert.match(sent[0].content, /Final report for VF-GOOD/);
		assert.ok(Number.isFinite(sent[0].details.elapsed), "a corrupt createdAt must not produce a NaN elapsed");
	});

	void it("watches a still-running run and steers the late result in (continued child)", async () => {
		const { repo, runDir, finished } = storeLiveRun();
		const { pi, sent } = recordingParent();

		assert.equal(await adoptOne(pi, repo, "session-origin"), "watching");
		assert.equal(getLiveSlotCount(), 2, "the origin's watcher holds the fan-out slots");
		assert.equal(sent.length, 0, "nothing delivered while candidates still run");

		const { ended } = watchedRun(runDir);
		writeVerifiedRunManifest(runDir, finished);
		await ended;
		assert.equal(sent.length, 1);
		assert.match(sent[0].content, /Final report for VF-GOOD/);
		assert.equal(sent[0].options?.deliverAs, "steer");
		assert.equal(getLiveSlotCount(), 0, "adopted watcher released its slots");
	});

	void it("counts every candidate of an adopted live run, also above a lowered limit, and frees them at its end", async () => {
		const repo = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = createTestDir();
		initializeSpawnWidthForSession({ PI_SUBAGENT_MAX_SPAWN_WIDTH: "16" });
		const runId = "vf-test-12345678";
		const runDir = join(verifiedRunsBaseDir(repo), "verified-runs", runId);
		mkdirSync(runDir, { recursive: true });
		const manifest = adoptionManifest(runId, repo);
		const now = new Date().toISOString();
		manifest.version = 4;
		manifest.state = "running";
		manifest.lease = { pid: process.pid, label: "fixture", startedAt: now, heartbeatAt: now };
		manifest.request.candidateCount = 20;

		const [candidate] = manifest.request.candidates;
		assert.ok(candidate);

		manifest.request.candidates = Array.from({ length: 20 }, (_, index) => ({
			...candidate,
			index: index + 1,
			sessionFile: `/candidate-${index}.jsonl`,
		}));

		writeVerifiedRunManifest(runDir, manifest);

		const adopted = await adoptVerifiedRuns(recordingParent().pi, repo, { sessionId: ADOPTION_SESSION_ID });

		assert.equal(adopted[0]?.action, "watching");
		assert.equal(getLiveSlotCount(), 20, "all 20 running candidates hold a slot");
		assert.equal(tryAcquireSlots(1, getSpawnWidthLimit()), false, "no new child fits above the limit");

		await stopWatching();
		assert.equal(getLiveSlotCount(), 0, "the watcher's end frees exactly what it took");
	});

	void it("observes without reserving spawn width for a run it may not deliver", async () => {
		const { repo } = storeLiveRun();

		assert.equal(await adoptOne(recordingParent().pi, repo, "session-stranger"), "watching");
		assert.equal(getLiveSlotCount(), 0, "an observer reserves nothing");
		await stopWatching();
		assert.equal(getLiveSlotCount(), 0, "the end of the watch frees nothing it did not take");
	});

	void it("delivers a finished run only to its authorized recipient session", async () => {
		const { repo } = storeFinishedRun(["session-origin", "session-ancestor"]);
		const { pi, sent } = recordingParent();

		assert.equal(await adoptOne(pi, repo, "session-stranger"), "awaiting-origin");
		assert.equal(sent.length, 1, "an unrelated session gets the provenance notice only");
		assert.match(sent[0].content, /handed back this run's winner on branch `pi-subagents\/vf\/stored-delivery\/w1`/);
		assert.doesNotMatch(
			sent[0].content,
			/Final report/,
			"an unrelated session must not receive another session's report",
		);

		assert.equal(await adoptOne(pi, repo, "session-origin"), "delivered");
		assert.equal(sent.length, 2, "notice for the stranger, report for the origin");
		assert.match(sent[1].content, /Final report for VF-GOOD/);
		assert.match(sent[1].content, /Stored handoff block for pi-subagents\/vf\/stored-delivery\/w1\./);

		assert.equal(await adoptOne(pi, repo, "session-ancestor"), "already-delivered");
		assert.equal(sent.length, 2);
	});

	void it("ignores runs from a different repo that merely shares the project basename", async () => {
		const { repo } = storeFinishedRun();
		const otherRepo = projectFolder();
		assert.equal(verifiedRunsBaseDir(otherRepo), verifiedRunsBaseDir(repo), "both projects share one cache folder");
		const { pi, sent } = recordingParent();

		assert.equal(await adoptOne(pi, otherRepo, "session-origin"), "foreign");
		assert.equal(sent.length, 0, "a same-named repo is not this run's project");

		assert.equal(await adoptOne(pi, repo, "session-origin"), "delivered");
		assert.equal(sent.length, 1);
	});

	void it("refuses a non-recipient session's kill on an adopted verified run, and lets the operator cancel it", async () => {
		const supervisor = startSleeperGroup();
		const { repo, runDir, paths } = storeLiveRun(supervisor.pid);

		assert.equal(await adoptOne(recordingParent().pi, repo, "session-stranger"), "watching");
		const { running } = watchedRun(runDir);

		await assert.rejects(() => stopRunningSubagent(running), /not an authorized recipient/);
		assert.equal(existsSync(paths.cancelSentinel), false, "no cancel sentinel written");
		assert.equal(isPidAlive(supervisor.pid), true, "the supervisor was not signalled");

		await stopRunningSubagent(running, { by: "operator", wake: true });
		assert.equal(existsSync(paths.cancelSentinel), true, "operator cancel writes the sentinel");
		await waitUntil(() => !isPidAlive(supervisor.pid), "the signalled supervisor's exit", RUN_TIMEOUT);
		await stopWatching();
	});

	for (const state of ["cancelled", "failed"] as const) {
		void it(`carries the operator's note and wake choice to the origin session's report of a run that ${state}, also when another session asked for the stop`, async () => {
			const supervisor = startSleeperGroup();
			const { repo, runDir } = storeLiveRun(supervisor.pid);

			await adoptOne(recordingParent().pi, repo, "session-stranger");
			await stopRunningSubagent(watchedRun(runDir).running, { by: "operator", note: "wrong branch", wake: false });
			await waitUntil(() => !isPidAlive(supervisor.pid), "the signalled supervisor's exit", RUN_TIMEOUT);
			await stopWatching();
			runningSubagents.clear();
			writeVerifiedRunManifest(runDir, { ...readVerifiedRunManifest(runDir), state, lease: null, result: null });

			const { pi, sent } = recordingParent();

			await adoptOne(pi, repo, "session-origin");
			assert.equal(sent.length, 1);
			assert.match(sent[0]?.content ?? "", /"wrong branch"\. Do not launch or resume it again unless asked\./);
			assert.equal(sent[0]?.options?.triggerTurn, false);
			assert.equal(sent[0]?.details.status, state);
		});
	}

	void it("gives a wait on an adopted run the same end as the report when the operator stops it", async () => {
		const supervisor = startSleeperGroup();
		const { repo, runDir } = storeLiveRun(supervisor.pid);

		await adoptOne(recordingParent().pi, repo, "session-origin");
		const { running } = watchedRun(runDir);
		const waiting = waitForSubagent({ id: running.id });

		requestVerifiedRunCancel(runDir, { by: "operator", note: "wrong branch", wake: true });
		writeVerifiedRunManifest(runDir, {
			...readVerifiedRunManifest(runDir),
			state: "cancelled",
			lease: null,
			result: null,
		});
		const answer = JSON.stringify((await waiting).content);

		assert.match(answer, /was stopped by the operator/);
		assert.match(answer, /wrong branch/);
		assert.doesNotMatch(answer, /provider/);
	});

	void it("still reports a run whose cancel file was torn while it was written", async () => {
		const { repo, runDir, paths } = storeFinishedRun();
		writeFileSync(paths.cancelSentinel, '{"requestedAt":');
		const { pi, sent } = recordingParent();

		assert.equal(await adoptOne(pi, repo, "session-origin"), "delivered");
		assert.equal(sent.length, 1);
		assert.equal(acceptedOperatorStop(runDir), undefined);
	});

	void it("lets the origin session cancel its own adopted run", async () => {
		const supervisor = startSleeperGroup();
		const { repo, runDir, paths } = storeLiveRun(supervisor.pid);

		assert.equal(await adoptOne(recordingParent().pi, repo, "session-origin"), "watching");
		await stopRunningSubagent(watchedRun(runDir).running);
		assert.equal(existsSync(paths.cancelSentinel), true, "the supervisor is asked to cancel");
		await waitUntil(() => !isPidAlive(supervisor.pid), "the signalled supervisor's exit", RUN_TIMEOUT);
		await stopWatching();
	});

	void it("serializes supervisor respawn behind a care lease", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const holdFile = holdAttempts(parent);

		const { runDir } = await buildSupervisedRun(repo, fakePi, captureDir, [
			{ marker: "VF-GOOD", holdFile, change: "good change" },
			{ marker: "VF-MID", holdFile, change: "mid change" },
		]);

		const supervisorPid = (await waitForState(runDir, "running")).lease?.pid;
		assert.ok(supervisorPid, "the supervisor claimed the run");
		process.kill(supervisorPid, "SIGKILL");
		await waitUntil(() => !isPidAlive(supervisorPid), "the killed supervisor's exit", RUN_TIMEOUT);

		const { careLease } = verifiedRunFilePaths(runDir);
		writeFileSync(careLease, `${JSON.stringify({ pid: process.pid, takenAt: new Date().toISOString() })}\n`);
		assert.throws(
			() => respawnVerifiedSupervisor(runDir),
			(error: Error) => {
				assert.match(error.message, /care lease/);
				assert.match(error.message, /a concurrent session is already replacing this supervisor/);

				return true;
			},
		);

		const deadHolder = spawnSync("true", { encoding: "utf8" });
		writeFileSync(careLease, `${JSON.stringify({ pid: deadHolder.pid, takenAt: new Date().toISOString() })}\n`);
		respawnVerifiedSupervisor(runDir);
		await waitUntil(() => !existsSync(careLease), "the new supervisor's care lease release", RUN_TIMEOUT);

		const owner = readVerifiedRunManifest(runDir).lease?.pid;
		assert.notEqual(owner, supervisorPid, "the new supervisor owns the run before it frees the care lease");
		assert.equal(isPidAlive(owner), true);
		await cancelVerifiedRun(runDir, { timeoutMs: RUN_TIMEOUT });
	});

	void it("reclaims a delivery lease whose holder died and proves delivery with a receipt", async () => {
		const { repo, runDir, paths } = storeFinishedRun(["session-origin", "session-ancestor"]);
		writeDeliveryLease(runDir, spawnSync("true", { encoding: "utf8" }).pid);
		const { pi, sent } = recordingParent();

		assert.equal(await adoptOne(pi, repo, "session-ancestor"), "delivered");
		assert.equal(sent.length, 1, "the ancestor receives the report the dead origin never sent");
		const receipt = JSON.parse(readFileSync(paths.deliveryReceipt, "utf8"));
		assert.equal(receipt.sessionId, "session-ancestor");
		assert.equal(receipt.deliveryId, `${STORED_RUN_ID}-g1`);

		assert.equal(await adoptOne(pi, repo, "session-ancestor"), "already-delivered");
		assert.equal(sent.length, 1, "the receipt is the exactly-once proof");
	});

	void it("refuses to steal a delivery lease held by a live process, also for the holder's own session id", async () => {
		const { repo, runDir, paths } = storeFinishedRun(["session-origin", "session-ancestor"]);
		writeDeliveryLease(runDir, process.pid);
		const { pi, sent } = recordingParent();

		assert.equal(await adoptOne(pi, repo, "session-ancestor"), "lease-held");
		assert.equal(await adoptOne(pi, repo, "session-origin"), "lease-held");
		assert.equal(sent.length, 0, "a live holder's delivery must not be stolen");
		assert.equal(existsSync(paths.deliveryReceipt), false);
	});

	void it("delivers without triggering a turn when asked (print-mode adoption)", async () => {
		const { repo } = storeFinishedRun();
		const { pi, sent } = recordingParent();

		await adoptVerifiedRuns(pi, repo, { sessionId: "session-origin", triggerTurn: false });

		assert.equal(sent.length, 1);
		assert.equal(sent[0].details.deliveryId, `${STORED_RUN_ID}-g1`);
		assert.equal(sent[0].options?.triggerTurn, false, "print-mode adoption must not trigger a turn");
	});

	void it("resolves, never rejects, an adopted watcher at session shutdown", async () => {
		const { repo, paths } = storeLiveRun();

		assert.equal(await adoptOne(recordingParent().pi, repo, "session-origin"), "watching");
		const [result] = await stopWatching();
		assert.match(result.summary, /stopped watching/);
		assert.equal(existsSync(paths.cancelSentinel), false, "aborting the watch must not cancel the run");
	});

	void it("refuses lease and receipt when the result rotated after the caller's snapshot", () => {
		const { runDir, finished } = storeFinishedRun();
		writeVerifiedRunManifest(runDir, { ...finished, resultGeneration: 2 });

		assert.deepEqual(
			acquireVerifiedRunDeliveryLease(runDir, {
				sessionId: "session-origin",
				expectedGeneration: verifiedRunResultGeneration(finished),
			}),
			{ acquired: false, reason: "rotated" },
		);
		assert.throws(
			() => writeVerifiedRunDeliveryReceipt(runDir, { sessionId: "session-origin", deliveryId: `${STORED_RUN_ID}-g1` }),
			/Refusing delivery receipt/,
			"a late generation-1 receipt must not block the retry result",
		);
	});

	void it("releases its lease and reports unconfirmed when persistence fails", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
		const { repo, runDir, paths } = storeFinishedRun(["session-origin", "session-ancestor"]);
		const { pi } = recordingParent();

		const adopting = adoptVerifiedRuns(pi, repo, {
			sessionId: "session-origin",
			sessionFile: join(runDir, "never-written.jsonl"),
		});

		await passConfirmPolls(t, 35);
		assert.equal((await adopting)[0]?.action, "unconfirmed");
		assert.equal(existsSync(paths.deliveryReceipt), false, "no receipt without persistence");
		assert.equal(existsSync(paths.deliveryLease), false, "failed confirmation releases the lease");
		assert.equal(await adoptOne(pi, repo, "session-ancestor"), "delivered");
	});

	void it("delivers a retried generation to a process that already tracked the previous one", async () => {
		const { repo, runDir, finished, paths } = storeFinishedRun();
		const { pi, sent } = recordingParent();

		assert.equal(await adoptOne(pi, repo, "session-origin"), "delivered");
		writeVerifiedRunManifest(runDir, { ...finished, resultGeneration: 2 });
		rmSync(paths.deliveryReceipt);

		assert.equal(await adoptOne(pi, repo, "session-origin"), "delivered", "generation 2 is a new deliverable");
		assert.equal(sent.length, 2);
	});

	void it("adopts persisted legacy runs and delivers only to the origin authority", async () => {
		const repo = createTestDir();
		mkdirSync(join(repo, ".git"), { recursive: true });
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const writeLegacyRun = (runId: string, era: 2 | 3, usage: JsonObject) => {
			const runDir = join(verifiedRunsBaseDir(repo), "verified-runs", runId);
			mkdirSync(runDir, { recursive: true });
			writeFileSync(
				join(runDir, "manifest.json"),
				`${JSON.stringify(storedLegacyManifest(runId, era, usage, { sourceRepo: repo }), null, "\t")}\n`,
			);
		};

		writeLegacyRun("vf-legacy-v2", 2, { calls: 4, inputTokens: 100, outputTokens: 10 });
		writeLegacyRun("vf-legacy-calls", 3, { calls: 4 });

		const { pi, sent } = recordingParent();

		const stranger = await adoptVerifiedRuns(pi, repo, { sessionId: "session-stranger" });
		assert.deepEqual(
			stranger.filter((entry) => entry.runId.startsWith("vf-legacy")).map((entry) => entry.action),
			["awaiting-origin", "awaiting-origin"],
		);
		assert.equal(sent.length, 0);

		const origin = await adoptVerifiedRuns(pi, repo, { sessionId: "session-origin" });
		assert.deepEqual(
			origin.filter((entry) => entry.runId.startsWith("vf-legacy")).map((entry) => entry.action),
			["delivered", "delivered"],
		);
		assert.equal(sent.length, 2, "one rendered report per legacy run");

		const callsReport = sent.find((message) => /4 calls, 0 in \/ 0 out tokens/.test(message.content));
		const countedReport = sent.find((message) => /4 calls, 100 in \/ 10 out tokens/.test(message.content));
		assert.ok(callsReport, "the calls-only run renders with the established zero defaults");
		assert.ok(countedReport, "the version-2 run renders with its stored counts");
		assert.doesNotMatch(callsReport.content, /undefined/, "absent token counts must not render as undefined");
		assert.match(countedReport.content, /Final report for VF-GOOD/);
		assert.equal(
			existsSync(join(artifactRoot, "projects", basename(repo), "verified-runs", "vf-legacy-v2", "delivery.receipt")),
			true,
		);
		assert.equal(
			existsSync(
				join(artifactRoot, "projects", basename(repo), "verified-runs", "vf-legacy-calls", "delivery.receipt"),
			),
			true,
		);
	});

	void it("freezes recipients fail-closed on unreadable or mismatched lineage", () => {
		const dir = createTestDir();

		const header = (id: string, extra: JsonObject = {}) =>
			`${JSON.stringify({ type: "session", version: 1, id, timestamp: "2026-08-25T00:00:00Z", cwd: dir, ...extra })}\n`;

		const mismatched = join(dir, "mismatched.jsonl");
		writeFileSync(mismatched, header("session-someone-else"));
		assert.deepEqual(
			resolveAuthorizedRecipients(mismatched, "session-origin"),
			["session-origin"],
			"a mismatched origin file must not extend recipients",
		);
		const ancestorFile = join(dir, "lineage-ancestor.jsonl");
		writeFileSync(ancestorFile, header("session-ancestor"));
		const mismatchedWithParent = join(dir, "mismatched-parent.jsonl");
		writeFileSync(mismatchedWithParent, header("session-someone-else", { parentSession: ancestorFile }));
		assert.deepEqual(
			resolveAuthorizedRecipients(mismatchedWithParent, "session-origin"),
			["session-origin"],
			"an origin file whose header id disagrees is not followed, even with a parent link",
		);
		const a = join(dir, "a.jsonl");
		const b = join(dir, "b.jsonl");
		writeFileSync(a, header("session-a", { parentSession: b }));
		writeFileSync(b, header("session-b", { parentSession: a }));
		const cycled = resolveAuthorizedRecipients(a, "session-a");
		assert.deepEqual(cycled, ["session-a", "session-b"], "the cycle terminates without duplicates");
		const junk = join(dir, "junk.jsonl");
		writeFileSync(junk, `{"type":"message"}\n`);
		assert.deepEqual(resolveAuthorizedRecipients(junk, "session-junk"), ["session-junk"]);
	});
});
