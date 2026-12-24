import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { JsonObject } from "../../src/session/session-json.ts";
import { adoptVerifiedRuns } from "../../src/vf/run/adopt.ts";
import { cancelVerifiedRun, respawnVerifiedSupervisor, waitForVerifiedRunResult } from "../../src/vf/run/client.ts";
import { verifiedRunsBaseDir, resolveAuthorizedRecipients } from "../../src/vf/run/launch.ts";
import {
	acquireVerifiedRunDeliveryLease,
	readVerifiedRunManifest,
	verifiedRunFilePaths,
	verifiedRunResultGeneration,
	writeVerifiedRunDeliveryReceipt,
	writeVerifiedRunManifest,
} from "../../src/vf/run/types.ts";
import {
	getLiveSlotCount,
	getSpawnWidthLimit,
	initializeSpawnWidthForSession,
	tryAcquireSlots,
} from "../../src/launch/spawn-width.ts";
import { runningSubagents, stopRunningSubagent } from "../../src/wiring.ts";
import { moduleAbortController } from "../../src/child-run/state.ts";
import { isPidAlive } from "../../src/process/pid-liveness.ts";
import { recordingParent } from "../support/parent-messages.ts";
import { assert, createTestDir, waitUntil } from "../support/index.ts";
import {
	buildSupervisedRun,
	gitRun as run,
	setupVerifiedRunFixture as setupFixture,
	storedHandedBackManifest,
	storedLegacyManifest,
	waitForVerifiedRunState as waitForState,
	writeStoredVerifiedRun,
} from "../support/verified-runs.ts";
import { isolateGitForSuite } from "../support/git-repository.ts";
import { ADOPTION_SESSION_ID, adoptionManifest } from "../support/verified-run-adoption.ts";
import { resetRuntimeSlots } from "../support/runtime-slots.ts";
import { resetSubagentState } from "../support/running-subagents.ts";

const RUN_TIMEOUT = 120_000;

let fixtureRoot = "";

afterEach(() => {
	resetSubagentState();
	resetRuntimeSlots("spawnWidth");

	if (fixtureRoot) {
		rmSync(fixtureRoot, { recursive: true, force: true });
		fixtureRoot = "";
	}
});

function messageText(content: string | Array<{ type: string; text?: string }>) {
	return Array.isArray(content) ? content.map((block) => block.text ?? "").join("") : content;
}

interface CapturedSink {
	messages: Array<{ content: string }>;
	sink: Pick<ExtensionAPI, "sendMessage">;
}

function captureSink() {
	const messages: Array<{ content: string }> = [];

	return {
		messages,
		sink: {
			sendMessage: (message) => {
				messages.push({ content: messageText(message.content) });
			},
		},
	} satisfies CapturedSink;
}

void describe("verified fan-out reattach", () => {
	isolateGitForSuite();

	void it("delivers a finished run exactly once to a reattaching parent", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			],
			{ baseDir: verifiedRunsBaseDir(repo), parentSessionId: "session-origin" },
		);

		await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		const { messages, sink } = captureSink();
		const first = await adoptVerifiedRuns(sink, repo, { sessionId: "session-origin" });
		assert.equal(first.find((entry) => entry.runDir === runDir)?.action, "delivered");
		assert.equal(messages.length, 1);
		assert.match(messages[0].content, /Final report for VF-GOOD/);
		const second = await adoptVerifiedRuns(sink, repo, { sessionId: "session-origin" });
		assert.equal(second.find((entry) => entry.runDir === runDir)?.action, "already-delivered");
		assert.equal(messages.length, 1, "exactly-once delivery via the claim file");
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("still delivers a finished run whose manifest timestamp is corrupt", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			],
			{ baseDir: verifiedRunsBaseDir(repo), parentSessionId: "session-origin" },
		);

		await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		const manifest = readVerifiedRunManifest(runDir);
		manifest.createdAt = "not-a-date";
		writeFileSync(verifiedRunFilePaths(runDir).manifest, JSON.stringify(manifest));

		const { pi, sent } = recordingParent();
		const adopted = await adoptVerifiedRuns(pi, repo, { sessionId: "session-origin" });
		assert.equal(adopted.find((entry) => entry.runDir === runDir)?.action, "delivered");

		assert.equal(sent.length, 1);
		assert.match(sent[0].content, /Final report for VF-GOOD/);
		assert.ok(Number.isFinite(sent[0].details.elapsed), "a corrupt createdAt must not produce a NaN elapsed");
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("watches a still-running run and steers the late result in (continued child)", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", beforeMs: 3_000, change: "good change" },
				{ marker: "VF-MID", beforeMs: 3_000, change: "mid change" },
			],
			{ baseDir: verifiedRunsBaseDir(repo), parentSessionId: "session-origin" },
		);

		await waitForState(runDir, "running");
		const { messages, sink } = captureSink();
		const adopted = await adoptVerifiedRuns(sink, repo, { sessionId: "session-origin" });
		assert.equal(adopted.find((entry) => entry.runDir === runDir)?.action, "watching");
		assert.equal(getLiveSlotCount(), 2, "the origin's watcher holds the fan-out slots");
		assert.equal(messages.length, 0, "nothing delivered while candidates still run");
		await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		await waitUntil(() => getLiveSlotCount() === 0, "the adopted watcher's end", RUN_TIMEOUT);
		assert.equal(messages.length, 1);
		assert.match(messages[0].content, /Final report for VF-GOOD/);
		assert.equal(getLiveSlotCount(), 0, "adopted watcher released its slots");
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("counts every candidate of an adopted live run, also above a lowered limit, and frees them at its end", async () => {
		const repo = createTestDir();
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;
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

		const adopted = await adoptVerifiedRuns(captureSink().sink, repo, { sessionId: ADOPTION_SESSION_ID });

		assert.equal(adopted[0]?.action, "watching");
		assert.equal(getLiveSlotCount(), 20, "all 20 running candidates hold a slot");
		assert.equal(tryAcquireSlots(1, getSpawnWidthLimit()), false, "no new child fits above the limit");

		const watchers = [...runningSubagents.values()].flatMap((running) =>
			running.completionPromise ? [running.completionPromise] : [],
		);

		moduleAbortController.abort();
		await Promise.all(watchers);
		assert.equal(getLiveSlotCount(), 0, "the watcher's end frees exactly what it took");
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("observes without reserving spawn width for a run it may not deliver", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", beforeMs: 10_000, change: "good change" },
				{ marker: "VF-MID", beforeMs: 10_000, change: "mid change" },
			],
			{ baseDir: verifiedRunsBaseDir(repo), parentSessionId: "session-origin" },
		);

		await waitForState(runDir, "running");
		const { sink } = captureSink();
		const adopted = await adoptVerifiedRuns(sink, repo, { sessionId: "session-stranger" });
		assert.equal(adopted.find((entry) => entry.runDir === runDir)?.action, "watching");
		assert.equal(getLiveSlotCount(), 0, "an observer reserves nothing");
		await cancelVerifiedRun(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(getLiveSlotCount(), 0);
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("delivers a finished run only to its authorized recipient session", async () => {
		const repo = createTestDir();
		mkdirSync(join(repo, ".git"), { recursive: true });
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const runDir = writeStoredVerifiedRun(
			verifiedRunsBaseDir(repo),
			"vf-stored-recipients",
			storedHandedBackManifest("vf-stored-recipients", repo, ["session-origin", "session-ancestor"]),
		);

		const { messages, sink } = captureSink();

		const stranger = await adoptVerifiedRuns(sink, repo, { sessionId: "session-stranger" });
		assert.equal(stranger.find((entry) => entry.runDir === runDir)?.action, "awaiting-origin");
		assert.equal(messages.length, 1, "an unrelated session gets the provenance notice only");
		assert.match(
			messages[0].content,
			/handed back this run's winner on branch `pi-subagents\/vf\/stored-recipients\/w1`/,
		);
		assert.doesNotMatch(
			messages[0].content,
			/Final report/,
			"an unrelated session must not receive another session's report",
		);

		const origin = await adoptVerifiedRuns(sink, repo, { sessionId: "session-origin" });
		assert.equal(origin.find((entry) => entry.runDir === runDir)?.action, "delivered");
		assert.equal(messages.length, 2, "notice for the stranger, report for the origin");
		assert.match(messages[1].content, /Final report for VF-GOOD/);
		assert.match(messages[1].content, /Stored handoff block for pi-subagents\/vf\/stored-recipients\/w1\./);

		const ancestor = await adoptVerifiedRuns(sink, repo, { sessionId: "session-ancestor" });
		assert.equal(ancestor.find((entry) => entry.runDir === runDir)?.action, "already-delivered");
		assert.equal(messages.length, 2);
		rmSync(repo, { recursive: true, force: true });
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("ignores runs from a different repo that merely shares the project basename", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;
		const otherParent = join(createTestDir(), "other");
		mkdirSync(otherParent, { recursive: true });
		const otherRepo = join(otherParent, "repo");
		mkdirSync(otherRepo, { recursive: true });
		run(otherRepo, "init", "-q");
		run(otherRepo, "config", "user.email", "test@localhost");
		run(otherRepo, "config", "user.name", "Test");
		writeFileSync(join(otherRepo, "README.md"), "# other repo\n");
		run(otherRepo, "add", "-A");
		run(otherRepo, "commit", "-q", "-m", "base");

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			],
			{
				baseDir: verifiedRunsBaseDir(repo),
				parentSessionId: "session-origin",
			},
		);

		await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		const { messages, sink } = captureSink();

		const foreign = await adoptVerifiedRuns(sink, otherRepo, { sessionId: "session-origin" });
		assert.equal(foreign.find((entry) => entry.runDir === runDir)?.action, "foreign");
		assert.equal(messages.length, 0, "a same-named repo is not this run's project");

		const home = await adoptVerifiedRuns(sink, repo, { sessionId: "session-origin" });
		assert.equal(home.find((entry) => entry.runDir === runDir)?.action, "delivered");
		assert.equal(messages.length, 1);
		rmSync(artifactRoot, { recursive: true, force: true });
		rmSync(otherParent, { recursive: true, force: true });
	});

	void it("refuses a non-recipient session's kill on an adopted verified run", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", beforeMs: 10_000, change: "good change" },
				{ marker: "VF-MID", beforeMs: 10_000, change: "mid change" },
			],
			{ baseDir: verifiedRunsBaseDir(repo), parentSessionId: "session-origin" },
		);

		await waitForState(runDir, "running");
		const { sink } = captureSink();
		const adopted = await adoptVerifiedRuns(sink, repo, { sessionId: "session-stranger" });
		assert.equal(adopted.find((entry) => entry.runDir === runDir)?.action, "watching");
		const running = runningSubagents.get(runDir.slice(-8));
		assert.ok(running, "the run is registered");
		assert.ok(running, "observer watcher registered");

		await assert.rejects(() => stopRunningSubagent(running), /not an authorized recipient/);
		assert.equal(existsSync(join(runDir, "cancel")), false, "no cancel sentinel written");
		await stopRunningSubagent(running, { operator: true });
		assert.equal(existsSync(join(runDir, "cancel")), true, "operator cancel writes the sentinel");
		await cancelVerifiedRun(runDir, { timeoutMs: RUN_TIMEOUT });
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("lets the origin session cancel its own adopted run", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", beforeMs: 10_000, change: "good change" },
				{ marker: "VF-MID", beforeMs: 10_000, change: "mid change" },
			],
			{ baseDir: verifiedRunsBaseDir(repo), parentSessionId: "session-origin" },
		);

		await waitForState(runDir, "running");
		const { sink } = captureSink();
		const adopted = await adoptVerifiedRuns(sink, repo, { sessionId: "session-origin" });
		assert.equal(adopted.find((entry) => entry.runDir === runDir)?.action, "watching");
		const running = runningSubagents.get(runDir.slice(-8));
		assert.ok(running, "the run is registered");
		await stopRunningSubagent(running);
		const final = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(final.state, "cancelled");
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("serializes supervisor respawn behind a care lease", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", beforeMs: 10_000, change: "good change" },
				{ marker: "VF-MID", beforeMs: 10_000, change: "mid change" },
			],
			{ baseDir: verifiedRunsBaseDir(repo), parentSessionId: "session-origin" },
		);

		await waitForState(runDir, "running");
		const supervisorLease = readVerifiedRunManifest(runDir).lease;
		assert.ok(supervisorLease, "the supervisor claimed the run");
		const supervisorPid = supervisorLease.pid;
		process.kill(supervisorPid, "SIGKILL");
		await waitUntil(() => !isPidAlive(supervisorPid), "the killed supervisor's exit", RUN_TIMEOUT);

		writeFileSync(
			join(runDir, "care.lease"),
			`${JSON.stringify({ pid: process.pid, takenAt: new Date().toISOString() })}\n`,
		);
		assert.throws(
			() => respawnVerifiedSupervisor(runDir),
			(error: Error) => {
				assert.match(error.message, /care lease/);
				assert.match(error.message, /a concurrent session is already replacing this supervisor/);

				return true;
			},
		);

		const deadHolder = spawnSync("true", { encoding: "utf8" });
		writeFileSync(
			join(runDir, "care.lease"),
			`${JSON.stringify({ pid: deadHolder.pid, takenAt: new Date().toISOString() })}\n`,
		);
		respawnVerifiedSupervisor(runDir);
		await waitForState(runDir, "running");

		await waitUntil(() => !existsSync(join(runDir, "care.lease")), "the new supervisor's care lease release", 5_000);
		assert.equal(existsSync(join(runDir, "care.lease")), false, "care lease released by the new supervisor");
		await cancelVerifiedRun(runDir, { timeoutMs: RUN_TIMEOUT });
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("reclaims a delivery lease whose holder died and proves delivery with a receipt", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir, runId } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			],
			{
				baseDir: verifiedRunsBaseDir(repo),
				parentSessionId: "session-origin",
				authorizedRecipients: ["session-origin", "session-ancestor"],
			},
		);

		await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		const deadHolder = spawnSync("true", { encoding: "utf8" });
		writeFileSync(
			join(runDir, "delivery.lease"),
			`${JSON.stringify(
				{
					sessionId: "session-origin",
					pid: deadHolder.pid,
					generation: 1,
					deliveryId: `${runId}-g1`,
					acquiredAt: new Date().toISOString(),
				},
				null,
				"\t",
			)}\n`,
		);

		const { messages, sink } = captureSink();

		const reclaimed = await adoptVerifiedRuns(sink, repo, {
			sessionId: "session-ancestor",
			confirmPersisted: async () => true,
		});

		assert.equal(reclaimed.find((entry) => entry.runDir === runDir)?.action, "delivered");
		assert.equal(messages.length, 1, "the ancestor receives the report the dead origin never sent");
		const receipt = JSON.parse(readFileSync(join(runDir, "delivery.receipt"), "utf8"));
		assert.equal(receipt.sessionId, "session-ancestor");
		assert.equal(receipt.deliveryId, `${runId}-g1`);

		const again = await adoptVerifiedRuns(sink, repo, {
			sessionId: "session-ancestor",
			confirmPersisted: async () => true,
		});

		assert.equal(again.find((entry) => entry.runDir === runDir)?.action, "already-delivered");
		assert.equal(messages.length, 1, "the receipt is the exactly-once proof");
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("refuses to steal a delivery lease held by a live process", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir, runId } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			],
			{
				baseDir: verifiedRunsBaseDir(repo),
				parentSessionId: "session-origin",
				authorizedRecipients: ["session-origin", "session-ancestor"],
			},
		);

		await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		writeFileSync(
			join(runDir, "delivery.lease"),
			`${JSON.stringify(
				{
					sessionId: "session-origin",
					pid: process.pid,
					generation: 1,
					deliveryId: `${runId}-g1`,
					acquiredAt: new Date().toISOString(),
				},
				null,
				"\t",
			)}\n`,
		);

		const { messages, sink } = captureSink();

		const refused = await adoptVerifiedRuns(sink, repo, {
			sessionId: "session-ancestor",
			confirmPersisted: async () => true,
		});

		assert.equal(refused.find((entry) => entry.runDir === runDir)?.action, "lease-held");
		assert.equal(messages.length, 0, "a live holder's delivery must not be stolen");
		assert.equal(existsSync(join(runDir, "delivery.receipt")), false);
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("treats a legacy delivery claim without a receipt as undelivered", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			],
			{ baseDir: verifiedRunsBaseDir(repo), parentSessionId: "session-origin" },
		);

		await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		writeFileSync(
			join(runDir, "delivery.claim"),
			`${JSON.stringify({ claimedAt: "2026-08-22T00:00:00Z", pid: -1 })}\n`,
		);
		const { messages, sink } = captureSink();

		const outcome = await adoptVerifiedRuns(sink, repo, {
			sessionId: "session-origin",
			confirmPersisted: async () => true,
		});

		assert.equal(outcome.find((entry) => entry.runDir === runDir)?.action, "delivered");
		assert.equal(messages.length, 1, "the report is not stranded by a bare legacy claim");
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("delivers without triggering a turn when asked (print-mode adoption)", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			],
			{ baseDir: verifiedRunsBaseDir(repo), parentSessionId: "session-origin" },
		);

		await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });

		const sends: Array<{ deliveryId: boolean; triggerTurn: boolean | undefined }> = [];

		const sink: Pick<ExtensionAPI, "sendMessage"> = {
			sendMessage: (message, options) => {
				sends.push({
					deliveryId: Reflect.has(message.details ?? {}, "deliveryId"),
					triggerTurn: options?.triggerTurn,
				});
			},
		};

		const outcome = await adoptVerifiedRuns(sink, repo, {
			sessionId: "session-origin",
			triggerTurn: false,
			confirmPersisted: async () => true,
		});

		assert.equal(outcome.find((entry) => entry.runDir === runDir)?.action, "delivered");
		const report = sends.find((send) => send.deliveryId);
		assert.ok(report, "report sent");
		assert.equal(report.triggerTurn, false, "print-mode adoption must not trigger a turn");
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("resolves, never rejects, an adopted watcher at session shutdown", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", beforeMs: 10_000, change: "good change" },
				{ marker: "VF-MID", beforeMs: 10_000, change: "mid change" },
			],
			{ baseDir: verifiedRunsBaseDir(repo), parentSessionId: "session-origin" },
		);

		await waitForState(runDir, "running");
		const { sink } = captureSink();
		const adopted = await adoptVerifiedRuns(sink, repo, { sessionId: "session-stranger" });
		assert.equal(adopted.find((entry) => entry.runDir === runDir)?.action, "watching");
		const running = runningSubagents.get(runDir.slice(-8));
		assert.ok(running, "the run is registered");
		moduleAbortController.abort();
		assert.ok(running.completionPromise, "the run has a completion promise");
		const result = await running.completionPromise;
		assert.match(result.summary, /stopped watching/);
		assert.equal(existsSync(join(runDir, "cancel")), false, "aborting the watch must not cancel the run");
		// WARNING: the run outlives the aborted watch; left running, its candidates recreate artifactRoot after the removal.
		await cancelVerifiedRun(runDir, { timeoutMs: RUN_TIMEOUT });
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("blocks a same-session live lease holder instead of overwriting it", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir, runId } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			],
			{ baseDir: verifiedRunsBaseDir(repo), parentSessionId: "session-origin" },
		);

		await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		writeFileSync(
			join(runDir, "delivery.lease"),
			`${JSON.stringify({
				sessionId: "session-origin",
				pid: process.pid,
				generation: 1,
				deliveryId: `${runId}-g1`,
				acquiredAt: new Date().toISOString(),
			})}\n`,
		);
		const lease = acquireVerifiedRunDeliveryLease(runDir, { sessionId: "session-origin" });
		assert.equal(lease.acquired, false, "a live holder blocks even its own session id in another process");
		assert.equal(lease.acquired ? "" : lease.reason, "live-lease");
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("refuses lease and receipt when the result rotated after the caller's snapshot", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir, runId } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			],
			{ baseDir: verifiedRunsBaseDir(repo), parentSessionId: "session-origin" },
		);

		const terminal = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		const rotated = readVerifiedRunManifest(runDir);
		rotated.resultGeneration = 2;
		writeVerifiedRunManifest(runDir, rotated);

		const lease = acquireVerifiedRunDeliveryLease(runDir, {
			sessionId: "session-origin",
			expectedGeneration: verifiedRunResultGeneration(terminal),
		});

		assert.equal(lease.acquired, false, "stale-generation acquisition must be refused");
		assert.equal(lease.acquired ? "" : lease.reason, "rotated");
		assert.throws(
			() => writeVerifiedRunDeliveryReceipt(runDir, { sessionId: "session-origin", deliveryId: `${runId}-g1` }),
			/Refusing delivery receipt/,
			"a late generation-1 receipt must not block the retry result",
		);
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("releases its lease and reports unconfirmed when persistence fails", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			],
			{
				baseDir: verifiedRunsBaseDir(repo),
				parentSessionId: "session-origin",
				authorizedRecipients: ["session-origin", "session-ancestor"],
			},
		);

		await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		const { sink } = captureSink();

		const unconfirmed = await adoptVerifiedRuns(sink, repo, {
			sessionId: "session-origin",
			confirmPersisted: async () => false,
		});

		assert.equal(unconfirmed.find((entry) => entry.runDir === runDir)?.action, "unconfirmed");
		assert.equal(existsSync(join(runDir, "delivery.receipt")), false, "no receipt without persistence");
		assert.equal(existsSync(join(runDir, "delivery.lease")), false, "failed confirmation releases the lease");

		const takeover = await adoptVerifiedRuns(sink, repo, {
			sessionId: "session-ancestor",
			confirmPersisted: async () => true,
		});

		assert.equal(takeover.find((entry) => entry.runDir === runDir)?.action, "delivered");
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("delivers a retried generation to a process that already tracked the previous one", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			],
			{ baseDir: verifiedRunsBaseDir(repo), parentSessionId: "session-origin" },
		);

		await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		const { sink } = captureSink();

		const first = await adoptVerifiedRuns(sink, repo, {
			sessionId: "session-origin",
			confirmPersisted: async () => true,
		});

		assert.equal(first.find((entry) => entry.runDir === runDir)?.action, "delivered");
		const rotated = readVerifiedRunManifest(runDir);
		rotated.resultGeneration = 2;
		writeVerifiedRunManifest(runDir, rotated);
		rmSync(join(runDir, "delivery.receipt"), { force: true });

		const second = await adoptVerifiedRuns(sink, repo, {
			sessionId: "session-origin",
			confirmPersisted: async () => true,
		});

		assert.equal(
			second.find((entry) => entry.runDir === runDir)?.action,
			"delivered",
			"generation 2 is a new deliverable",
		);
		rmSync(artifactRoot, { recursive: true, force: true });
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

		const { messages, sink } = captureSink();

		const stranger = await adoptVerifiedRuns(sink, repo, { sessionId: "session-stranger" });
		assert.deepEqual(
			stranger.filter((entry) => entry.runId.startsWith("vf-legacy")).map((entry) => entry.action),
			["awaiting-origin", "awaiting-origin"],
		);
		assert.equal(messages.length, 0);

		const origin = await adoptVerifiedRuns(sink, repo, { sessionId: "session-origin" });
		assert.deepEqual(
			origin.filter((entry) => entry.runId.startsWith("vf-legacy")).map((entry) => entry.action),
			["delivered", "delivered"],
		);
		assert.equal(messages.length, 2, "one rendered report per legacy run");

		const callsReport = messages.find((message) => /4 calls, 0 in \/ 0 out tokens/.test(message.content));
		const countedReport = messages.find((message) => /4 calls, 100 in \/ 10 out tokens/.test(message.content));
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
		rmSync(repo, { recursive: true, force: true });
		rmSync(artifactRoot, { recursive: true, force: true });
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
