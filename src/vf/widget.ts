import { statSync } from "node:fs";
import { readVerifiedRunManifest, verifiedRunFilePaths, type VerifiedRunManifest } from "./run/types.ts";

export interface VerifiedCandidateDisplay {
	index: number;
	sessionFile: string;
	settled: boolean;
	exitCode: number | null;
}

interface VerifiedRunDisplay {
	state: VerifiedRunManifest["state"];
	candidateCount: number;
	candidates: VerifiedCandidateDisplay[];
}

const displayCache = new Map<string, { mtimeMs: number; display: VerifiedRunDisplay }>();

export function readVerifiedRunDisplay(runDir: string) {
	try {
		const mtimeMs = statSync(verifiedRunFilePaths(runDir).manifest).mtimeMs;
		const cached = displayCache.get(runDir);

		if (cached && cached.mtimeMs === mtimeMs) return cached.display;
		const manifest = readVerifiedRunManifest(runDir);

		const display: VerifiedRunDisplay = {
			state: manifest.state,
			candidateCount: manifest.request.candidateCount,
			candidates: manifest.request.candidates.map((spec) => {
				const runtime = manifest.candidates.find((candidate) => candidate.index === spec.index);

				return {
					index: spec.index,
					sessionFile: spec.sessionFile,
					settled: runtime?.settled ?? false,
					exitCode: runtime?.exitCode ?? null,
				};
			}),
		};

		displayCache.set(runDir, { mtimeMs, display });

		return display;
	} catch {
		displayCache.delete(runDir);

		return null;
	}
}
