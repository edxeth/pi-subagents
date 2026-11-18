import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
	createAttemptWorktrees,
	describeAttemptSource,
	planAttempts,
	type ProvisionedAttempt,
	takeAttemptLaunchSnapshot,
} from "../../src/vf/run/attempt-provision.ts";
import { verifiedRunDirFor } from "../../src/vf/run/client.ts";
import { writeVerifiedRunManifest, type VerifiedRunManifest } from "../../src/vf/run/types.ts";
import type { Claim } from "../../src/worktree/record.ts";
import { createCommittedRepository } from "./git-repository.ts";
import { createTestDir } from "./fixture-kit.ts";

interface AttemptRunFixture {
	outer: string;
	repo: string;
	runDir: string;
	manifest: VerifiedRunManifest;
	attempts: ProvisionedAttempt[];
	claims: Map<number, Claim>;
}

export async function provisionAttemptRun(runId: string, count: number) {
	const outer = realpathSync(createTestDir());
	const repo = createCommittedRepository(join(outer, "repo"), { "a.txt": "alpha\n" });
	const runDir = verifiedRunDirFor(join(outer, "artifacts"), runId);
	mkdirSync(runDir, { recursive: true });
	const checkout = await describeAttemptSource(repo);
	const snapshot = await takeAttemptLaunchSnapshot(checkout, join(outer, "worktrees"));

	const plans = await planAttempts(
		snapshot.launchSnapshot,
		{ id: runId, title: "Attempt run" },
		join(outer, "sessions"),
		count,
	);

	const attempts = await createAttemptWorktrees({
		checkout,
		snapshot: snapshot.launchSnapshot,
		attempts: plans,
		agent: "vf-worker",
		owner: { runId, runDir },
		sessionId: "attempt-run-fixture",
	});

	const now = new Date().toISOString();

	const manifest: VerifiedRunManifest = {
		version: 4,
		runId,
		createdAt: now,
		updatedAt: now,
		state: "running",
		leaseId: "fixture-lease",
		lease: null,
		request: {
			kind: "verified-fanout",
			name: "vf-fixture",
			title: "VF fixture",
			piCommand: "pi",
			piCommandArgs: [],
			taskArtifact: join(outer, "task.md"),
			taskPrompt: "task",
			sourceRepo: checkout.topLevel,
			baseCommit: snapshot.head,
			launchSnapshot: snapshot.launchSnapshot,
			agent: "vf-worker",
			candidateCount: count,
			candidates: attempts.map(({ plan }) => ({
				index: plan.index,
				sessionFile: plan.sessionFile,
				worktree: plan.worktreePath,
				internalBranch: plan.branch,
				childId: plan.childId,
				recordsFolder: plan.recordsFolder,
				args: [],
				env: {},
				launchEntryCount: 0,
			})),
			verifier: { model: "m", thinking: null, env: {}, criteriaPath: "/criteria.md" },
			env: {},
			parentSessionId: "session-origin",
			createdAt: now,
		},
		candidates: [],
		result: null,
		launchIntents: [],
	};

	writeVerifiedRunManifest(runDir, manifest);

	const fixture: AttemptRunFixture = {
		outer,
		repo,
		runDir,
		manifest,
		attempts,
		claims: new Map(attempts.map((attempt) => [attempt.plan.index, attempt.claim])),
	};

	return fixture;
}

export function settledRuntime(index: number, pid: number) {
	const runtime: VerifiedRunManifest["candidates"][number] = {
		index,
		pid,
		pgid: pid,
		startedAt: new Date().toISOString(),
		exitCode: 0,
		exitSignal: null,
		settled: true,
	};

	return runtime;
}
