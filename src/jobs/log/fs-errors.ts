import { type Dirent, readdirSync } from "node:fs";
import { hasErrorCode } from "../../error-code.ts";

interface FsError extends Error {
	code: string;
}

export function isFsError(error: unknown): error is FsError {
	return error instanceof Error && "code" in error;
}

export function entriesIfPresent(dir: string) {
	try {
		return readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if (hasErrorCode(error, "ENOENT", "ENOTDIR")) return [] satisfies Dirent[];

		throw error;
	}
}
