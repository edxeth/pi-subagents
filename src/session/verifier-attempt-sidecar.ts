import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { PersistedVerifierRunLaunchMetadata } from "./session-files.ts";

/**
 * The verifier attempt sidecar (plan decision 16): `<session file>.vf-attempt`
 * names the llm-as-a-verifier run and attempt a session belongs to, so resume
 * refuses the session. The fan-out launch writes it for every attempt before
 * the attempt starts, in every session mode: a `session-mode: standalone`
 * attempt has no session file at launch, so its launch metadata is never
 * persisted, but the path of its session file is already chosen.
 */

const SIDECAR_SCHEMA = Type.Object({
	runId: Type.String({ minLength: 1 }),
	index: Type.Integer({ minimum: 1 }),
});

function getVerifierAttemptSidecarPath(sessionFile: string): string {
	return `${sessionFile}.vf-attempt`;
}

/** Write the sidecar through a temporary file, so a reader sees all of it or nothing. */
export function writeVerifierAttemptSidecar(sessionFile: string, attempt: PersistedVerifierRunLaunchMetadata): void {
	const path = getVerifierAttemptSidecarPath(sessionFile);
	const temporary = `${path}.${process.pid}.tmp`;

	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(temporary, `${JSON.stringify({ runId: attempt.runId, index: attempt.index })}\n`, "utf8");
	renameSync(temporary, path);
}

/** The attempt the sidecar names, or null without a sidecar. A sidecar that cannot be used fails closed, naming its file. */
export function readVerifierAttemptSidecar(sessionFile: string): PersistedVerifierRunLaunchMetadata | null {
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

	return { runId: parsed.runId, index: parsed.index };
}
