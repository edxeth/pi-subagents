import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { PersistedVerifierRunLaunchMetadata } from "./session-files.ts";
import { readSidecar, replaceSidecar } from "./session-sidecars.ts";
import { getVerifierAttemptSidecarPath } from "./verifier-attempt-marker.ts";

const SIDECAR_SCHEMA = Type.Object({
	runId: Type.String({ minLength: 1 }),
	index: Type.Integer({ minimum: 1 }),
});

export function writeVerifierAttemptSidecar(sessionFile: string, attempt: PersistedVerifierRunLaunchMetadata) {
	const path = getVerifierAttemptSidecarPath(sessionFile);

	mkdirSync(dirname(path), { recursive: true });
	replaceSidecar(path, `${JSON.stringify({ runId: attempt.runId, index: attempt.index })}\n`);
}

export function readVerifierAttemptSidecar(sessionFile: string) {
	const path = getVerifierAttemptSidecarPath(sessionFile);
	let parsed: unknown;

	try {
		const text = readSidecar(path);

		if (text === undefined) return null;

		parsed = JSON.parse(text);
	} catch (error) {
		throw new Error(`the verifier attempt marker ${path} cannot be read: ${String(error)}`, { cause: error });
	}

	if (!Value.Check(SIDECAR_SCHEMA, parsed)) {
		throw new Error(`the verifier attempt marker ${path} is malformed: ${JSON.stringify(parsed)}`);
	}

	return { runId: parsed.runId, index: parsed.index } satisfies PersistedVerifierRunLaunchMetadata | null;
}
