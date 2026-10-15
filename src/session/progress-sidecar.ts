import { readFileSync, rmSync, writeFileSync } from "node:fs";

/**
 * The child's progress-stamp sidecar. The child updates it when it finishes an
 * assistant message or a tool call, and the parent's idle clock reads it beside
 * the session file. It carries progress the session file cannot show: a
 * `no-session` child has no file, and calls nested inside a script write no
 * transcript entry until the script returns.
 */
function getSubagentProgressSidecarPath(sessionFile: string): string {
	return `${sessionFile}.progress`;
}

/** Record that the child completed some output. Any change of the stamp is progress. */
export function writeSubagentProgressSidecar(sessionFile: string, stamp: string): void {
	writeFileSync(getSubagentProgressSidecarPath(sessionFile), stamp, "utf8");
}

/** The current stamp, or undefined while no stamp exists. */
export function readSubagentProgressSidecar(sessionFile: string): string | undefined {
	try {
		return readFileSync(getSubagentProgressSidecarPath(sessionFile), "utf8");
	} catch (error) {
		// No nested call completed yet, or the child removed the file at shutdown.
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;

		throw error;
	}
}

/** Remove the progress-stamp sidecar when the child session shuts down. */
export function clearSubagentProgressSidecar(sessionFile: string): void {
	rmSync(getSubagentProgressSidecarPath(sessionFile), { force: true });
}
