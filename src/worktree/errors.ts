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

export class ChildWorktreeError extends Error {
	readonly code: ChildWorktreeErrorCode;

	constructor(code: ChildWorktreeErrorCode, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "ChildWorktreeError";
		this.code = code;
	}
}
