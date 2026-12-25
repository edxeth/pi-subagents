export type ChildWorktreeErrorCode =
	| "not-a-repository"
	| "folder-missing"
	| "no-commits"
	| "repository-unreadable"
	| "sparse-checkout"
	| "root-inside-checkout"
	| "malformed-record"
	| "claim-held"
	| "records-folder-missing"
	| "claim-stale"
	| "claim-unreadable"
	| "include-unreadable"
	| "include-destination-conflict"
	| "include-link-escapes"
	| "include-untracked"
	| "worktree-folder-exists"
	| "child-branch-exists"
	| "rollback-incomplete"
	| "branch-checked-out";

export async function failureAfterCleanup(cause: Error, failedCleanup: string, cleanup: () => Promise<void>) {
	try {
		await cleanup();
	} catch (error) {
		const failure = error instanceof Error ? error.message : String(error);

		return new Error(`${cause.message}; ${failedCleanup} also failed: ${failure}`, { cause: error });
	}

	return cause;
}

export class ChildWorktreeError extends Error {
	readonly code: ChildWorktreeErrorCode;

	constructor(code: ChildWorktreeErrorCode, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "ChildWorktreeError";
		this.code = code;
	}
}
