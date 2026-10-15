import { readFileSync, rmSync, writeFileSync } from "node:fs";

/**
 * The child's nested-tool progress sidecar. A tool that runs other tools, such
 * as codemode, writes no transcript entry until it returns, so the session file
 * stays silent while its script works. The child records each completed nested
 * call here, and the parent's idle clock reads it beside the session file.
 */
function getSubagentProgressSidecarPath(sessionFile: string): string {
	return `${sessionFile}.progress`;
}

/** Record that a nested tool call completed. Any change of the stamp is progress. */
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

/** Remove the nested-tool progress sidecar when the child session shuts down. */
export function clearSubagentProgressSidecar(sessionFile: string): void {
	rmSync(getSubagentProgressSidecarPath(sessionFile), { force: true });
}
