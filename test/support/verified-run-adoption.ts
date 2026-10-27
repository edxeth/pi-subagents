import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { getArtifactProjectName } from "../../src/artifact-storage.ts";
import { type VerifiedRunManifest, writeVerifiedRunManifest } from "../../src/vf/run/types.ts";

/** Session id every adoption fixture run is addressed to. */
export const ADOPTION_SESSION_ID = "session-origin";

/** A terminal verified-run manifest addressed to the adoption test's session id. */
export function adoptionManifest(runId: string, cwd: string): VerifiedRunManifest {
	return {
		version: 3,
		runId,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		state: "completed",
		leaseId: "lease-1",
		lease: null,
		request: {
			kind: "verified-fanout",
			name: "worker",
			title: "t",
			piCommand: "pi",
			piCommandArgs: [],
			taskArtifact: "task.md",
			taskPrompt: "do it",
			sourceRepo: cwd,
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
			parentSessionId: ADOPTION_SESSION_ID,
			createdAt: "2026-01-01T00:00:00.000Z",
		},
		candidates: [],
		result: null,
	};
}

export function seedSettledRun(runId: string, cwd: string): string {
	const artifactRoot = process.env.PI_ARTIFACT_PROJECT_ROOT ?? "";
	const runDir = join(artifactRoot, getArtifactProjectName(cwd), "vf-runs", runId);
	mkdirSync(runDir, { recursive: true });
	writeVerifiedRunManifest(runDir, adoptionManifest(runId, cwd));

	return runDir;
}
