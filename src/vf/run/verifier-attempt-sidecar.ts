import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { PersistedVerifierRunLaunchMetadata } from "../../session/session-files.ts";
import { getVerifierAttemptSidecarPath } from "../../session/verifier-attempt-marker.ts";

const SIDECAR_SCHEMA = Type.Object({
	runId: Type.String({ minLength: 1 }),
	index: Type.Integer({ minimum: 1 }),
});

export function writeVerifierAttemptSidecar(sessionFile: string, attempt: PersistedVerifierRunLaunchMetadata) {
	const path = getVerifierAttemptSidecarPath(sessionFile);
	const temporary = `${path}.${process.pid}.tmp`;

	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(temporary, `${JSON.stringify({ runId: attempt.runId, index: attempt.index })}\n`, "utf8");
	renameSync(temporary, path);
}

export function readVerifierAttemptSidecar(sessionFile: string) {
	const path = getVerifierAttemptSidecarPath(sessionFile);

	if (!existsSync(path)) return null;

	let parsed: unknown;

	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new Error(`the verifier attempt marker ${path} cannot be read: ${String(error)}`, { cause: error });
	}

	if (!Value.Check(SIDECAR_SCHEMA, parsed)) {
		throw new Error(`the verifier attempt marker ${path} is malformed: ${JSON.stringify(parsed)}`);
	}

	return { runId: parsed.runId, index: parsed.index } satisfies PersistedVerifierRunLaunchMetadata | null;
}
