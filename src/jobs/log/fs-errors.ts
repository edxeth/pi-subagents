import { type Dirent, readdirSync } from "node:fs";

interface FsError extends Error {
	code: string;
}

export function isFsError(error: unknown): error is FsError {
	return error instanceof Error && "code" in error;
}

export function hasFsCode(error: unknown, ...codes: string[]): error is FsError {
	return isFsError(error) && codes.includes(error.code);
}

export function entriesIfPresent(dir: string) {
	try {
		return readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if (hasFsCode(error, "ENOENT", "ENOTDIR")) return [] satisfies Dirent[];

		throw error;
	}
}
