import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { assert, createTestDir } from "../support/index.ts";
import {
	readVerifiedRunManifest,
	verifiedRunFilePaths,
	verifiedRunResultGeneration,
	writeVerifiedRunManifest,
	type VerifiedRunManifest,
} from "../../src/vf/run/types.ts";
import {
	acquireVerifiedRunDeliveryLease,
	readVerifiedRunDeliveryReceipt,
	takeVerifiedRunCareLease,
} from "../../src/vf/run/run-leases.ts";
import { authorizedRecipientIds } from "../../src/vf/run/run-recipients.ts";
import { isJsonObject, type JsonObject } from "../../src/session/session-json.ts";
import { storedLegacyManifest } from "../support/verified-runs.ts";

const RUN_ID = "vf-reader";

function newRunDir() {
	const runDir = join(createTestDir(), RUN_ID);
	mkdirSync(runDir, { recursive: true });

	return runDir;
}

function manifestFixture() {
	const manifest: VerifiedRunManifest = {
		version: 3,
		runId: RUN_ID,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		state: "running",
		leaseId: "lease-1",
		lease: null,
		request: {
			kind: "verified-fanout",
			name: "n",
			title: "t",
			piCommand: "pi",
			piCommandArgs: [],
			taskArtifact: "task.md",
			taskPrompt: "do it",
			sourceRepo: "/repo",
			baseCommit: "abc",
			agent: "worker",
			candidateCount: 1,
			candidates: [
				{
					index: 1,
					sessionFile: "/s.jsonl",
					worktree: "/w",
					internalBranch: "b",
					args: [],
					env: {},
					launchEntryCount: 0,
				},
			],
			verifier: { model: "m", thinking: null, env: {}, criteriaPath: "/c.md" },
			env: {},
			parentSessionId: null,
			createdAt: "2026-01-01T00:00:00.000Z",
		},
		candidates: [],
		result: null,
	};

	return manifest;
}

function writeRaw(runDir: string, manifestJson: string) {
	writeFileSync(verifiedRunFilePaths(runDir).manifest, manifestJson);
}

void describe("verified-run manifest reader", () => {
	void it("round-trips a manifest and treats a missing result generation as the first", () => {
		const runDir = newRunDir();
		writeVerifiedRunManifest(runDir, manifestFixture());
		const read = readVerifiedRunManifest(runDir);
		assert.equal(read.runId, RUN_ID);
		assert.equal(verifiedRunResultGeneration(read), 1);
	});

	void it("tells missing, corrupt, wrong-version, misplaced, and unidentified manifests apart", () => {
		const runDir = newRunDir();
		assert.throws(() => readVerifiedRunManifest(runDir), /does not exist/);

		writeFileSync(verifiedRunFilePaths(runDir).manifest, '{"version": 3,');
		assert.throws(() => readVerifiedRunManifest(runDir), /is not valid JSON/);

		for (const garbage of ["null", "[]", '"x"']) {
			writeFileSync(verifiedRunFilePaths(runDir).manifest, garbage);
			assert.throws(() => readVerifiedRunManifest(runDir), /has version undefined/);
		}

		writeRaw(runDir, JSON.stringify({ ...manifestFixture(), version: 99 }));
		assert.throws(() => readVerifiedRunManifest(runDir), /has version 99/);
		writeRaw(runDir, JSON.stringify({ ...manifestFixture(), runId: "vf-other" }));
		assert.throws(() => readVerifiedRunManifest(runDir), /names run "vf-other" but lives in/);
		writeRaw(runDir, JSON.stringify({ ...manifestFixture(), request: null }));
		assert.throws(() => readVerifiedRunManifest(runDir), /missing its verified-fanout request/);
	});

	void it("rejects a manifest whose body is mis-shaped, without touching legacy fields", () => {
		const runDir = newRunDir();
		const fixture = manifestFixture();

		for (const broken of [
			{ ...fixture, state: "paused" },
			{ ...fixture, candidates: [{ index: 1 }] },
			{ ...fixture, request: { ...fixture.request, candidates: [{ index: 1 }] } },
			{ ...fixture, result: { ok: true } },
		]) {
			writeRaw(runDir, JSON.stringify(broken));
			assert.throws(() => readVerifiedRunManifest(runDir), /does not have the verified-run shape/);
		}

		const legacy = { ...fixture, version: 2, futureField: { kept: true } };
		writeRaw(runDir, JSON.stringify(legacy));
		const read = readVerifiedRunManifest(runDir);
		assert.equal(read.version, 2);
		writeVerifiedRunManifest(runDir, read);
		assert.deepEqual(JSON.parse(readFileSync(verifiedRunFilePaths(runDir).manifest, "utf8")).futureField, {
			kept: true,
		});
	});
});

void describe("persisted legacy writer manifests", () => {
	void it("reads the version-2 writer's manifest and keeps the origin as the only authority", () => {
		const runDir = newRunDir();
		writeRaw(runDir, JSON.stringify(storedLegacyManifest(RUN_ID, 2, { calls: 2, inputTokens: 100, outputTokens: 10 })));
		const read = readVerifiedRunManifest(runDir);
		assert.equal(read.version, 2);
		assert.deepEqual(read.request.piCommandArgs, [], "the version-2 argv prefix was the bare piCommand");
		assert.deepEqual(authorizedRecipientIds(read), ["session-origin"], "legacy authority stays with the origin");
		assert.deepEqual(read.result?.selection?.usage, { calls: 2, inputTokens: 100, outputTokens: 10 });
		writeVerifiedRunManifest(runDir, read);
		assert.deepEqual(JSON.parse(readFileSync(verifiedRunFilePaths(runDir).manifest, "utf8")).request.piCommandArgs, []);
	});

	void it("delivers a version-2 run that recorded no origin to no session", () => {
		const runDir = newRunDir();
		writeRaw(
			runDir,
			JSON.stringify(
				storedLegacyManifest(RUN_ID, 2, { calls: 2, inputTokens: 1, outputTokens: 1 }, { parentSessionId: null }),
			),
		);
		assert.deepEqual(authorizedRecipientIds(readVerifiedRunManifest(runDir)), []);
	});

	void it("defaults the token counts that stored usage may omit", () => {
		const runDir = newRunDir();
		writeRaw(runDir, JSON.stringify(storedLegacyManifest(RUN_ID, 3, { calls: 2 })));
		const read = readVerifiedRunManifest(runDir);
		assert.equal(read.version, 3);
		assert.deepEqual(read.result?.selection?.usage, { calls: 2, inputTokens: 0, outputTokens: 0 });
		assert.deepEqual(authorizedRecipientIds(read), ["session-origin"]);
	});

	void it("still rejects legacy-era fields that are present but forged", () => {
		const runDir = newRunDir();

		writeRaw(runDir, JSON.stringify(storedLegacyManifest(RUN_ID, 2, { calls: 2 }, { piCommandArgs: "pi" })));
		assert.throws(() => readVerifiedRunManifest(runDir), /does not have the verified-run shape/);

		writeRaw(runDir, JSON.stringify(storedLegacyManifest(RUN_ID, 3, { calls: "2" })));
		assert.throws(() => readVerifiedRunManifest(runDir), /does not have the verified-run shape/);

		writeRaw(
			runDir,
			JSON.stringify(storedLegacyManifest(RUN_ID, 2, { calls: 2 }, { authorizedRecipients: "session-forged" })),
		);
		assert.throws(() => readVerifiedRunManifest(runDir), /does not have the verified-run shape/);
	});

	void it("rejects a legacy selection whose usage object is absent or non-object", () => {
		const runDir = newRunDir();

		const withoutUsage = storedLegacyManifest(RUN_ID, 3, { calls: 2 });
		const withoutUsageResult = withoutUsage.result;
		assert.ok(isJsonObject(withoutUsageResult));
		const withoutUsageSelection = withoutUsageResult.selection;
		assert.ok(isJsonObject(withoutUsageSelection));

		delete withoutUsageSelection.usage;
		writeRaw(runDir, JSON.stringify(withoutUsage));
		assert.throws(() => readVerifiedRunManifest(runDir), /does not have the verified-run shape/);

		const nonObjectResult: JsonObject = { ...storedLegacyManifest(RUN_ID, 3, { calls: 2 }), result: "garbage" };

		writeRaw(runDir, JSON.stringify(nonObjectResult));
		assert.throws(() => readVerifiedRunManifest(runDir), /does not have the verified-run shape/);
	});

	void it("reads the runtime blocks a newer writer stores: lease, argv, cancelled state, and apply result", () => {
		const runDir = newRunDir();
		const fixture = manifestFixture();

		fixture.state = "cancelled";
		fixture.lease = {
			pid: process.pid,
			label: "node",
			startedAt: "2026-01-01T00:00:00.000Z",
			heartbeatAt: "2026-01-01T00:00:00.000Z",
		};
		fixture.request.piCommandArgs = ["--verbose"];
		fixture.result = {
			ok: true,
			selection: null,
			failure: null,
			apply: {
				applied: true,
				code: "0",
				message: "applied cleanly",
				treeHash: "tree",
				worktreesRemoved: true,
				finishedAt: "2026-01-01T00:00:00.000Z",
			},
			artifacts: { traces: [], report: "/r.md", ranking: "/r.json" },
			elapsedMs: 5,
			finishedAt: "2026-01-01T00:00:00.000Z",
		};

		writeVerifiedRunManifest(runDir, fixture);
		const read = readVerifiedRunManifest(runDir);

		assert.equal(read.state, "cancelled");
		assert.deepEqual(read.lease, fixture.lease);
		assert.deepEqual(read.request.piCommandArgs, ["--verbose"]);
		assert.deepEqual(read.result?.apply?.applied, true);
	});
});

void describe("verified-run lease and receipt readers", () => {
	void it("a receipt without its delivery id proves nothing", () => {
		const runDir = newRunDir();
		writeVerifiedRunManifest(runDir, manifestFixture());
		writeFileSync(
			verifiedRunFilePaths(runDir).deliveryReceipt,
			JSON.stringify({ sessionId: "s", expectedGeneration: 1 }),
		);
		assert.equal(readVerifiedRunDeliveryReceipt(runDir), null);
		writeFileSync(
			verifiedRunFilePaths(runDir).deliveryReceipt,
			JSON.stringify({ sessionId: "s", deliveryId: `${RUN_ID}-g1` }),
		);
		assert.equal(readVerifiedRunDeliveryReceipt(runDir)?.deliveryId, `${RUN_ID}-g1`);
	});

	void it("a live holder blocks delivery even when its lease carries only pid and generation", () => {
		const runDir = newRunDir();
		writeVerifiedRunManifest(runDir, manifestFixture());
		const leasePath = verifiedRunFilePaths(runDir).deliveryLease;

		writeFileSync(leasePath, JSON.stringify({ pid: process.pid, generation: 1 }));
		assert.deepEqual(acquireVerifiedRunDeliveryLease(runDir, { sessionId: "s", expectedGeneration: 1 }), {
			acquired: false,
			reason: "live-lease",
		});
	});

	void it("reclaims a lease from a rotated generation or an unreadable file, never a live current one", () => {
		const runDir = newRunDir();
		writeVerifiedRunManifest(runDir, manifestFixture());
		const leasePath = verifiedRunFilePaths(runDir).deliveryLease;

		writeFileSync(leasePath, JSON.stringify({ pid: process.pid, generation: 99 }));
		assert.deepEqual(acquireVerifiedRunDeliveryLease(runDir, { sessionId: "s", expectedGeneration: 1 }), {
			acquired: true,
			deliveryId: `${RUN_ID}-g1`,
		});

		rmSync(leasePath);
		writeFileSync(leasePath, "{");
		assert.equal(acquireVerifiedRunDeliveryLease(runDir, { sessionId: "s", expectedGeneration: 1 }).acquired, true);
		writeFileSync(leasePath, JSON.stringify({ pid: "not-a-pid", generation: 1 }));
		assert.equal(acquireVerifiedRunDeliveryLease(runDir, { sessionId: "s", expectedGeneration: 1 }).acquired, true);
	});

	void it("serializes respawn on a live care lease and takes over an unowned or unreadable one", () => {
		const runDir = newRunDir();
		const carePath = verifiedRunFilePaths(runDir).careLease;

		writeFileSync(carePath, JSON.stringify({ pid: process.pid }));
		assert.deepEqual(takeVerifiedRunCareLease(runDir), { taken: false, holderPid: process.pid });
		writeFileSync(carePath, "{}");
		assert.equal(takeVerifiedRunCareLease(runDir).taken, true);
		writeFileSync(carePath, "not json");
		assert.equal(takeVerifiedRunCareLease(runDir).taken, true);
	});
});
