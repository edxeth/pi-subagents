/** Why a child worktree could not be prepared or used; callers branch on the code, users read the message. */
export type ChildWorktreeErrorCode =
	/** The folder is not inside a Git working tree (or does not exist). */
	| "not-a-repository"
	/** The repository has no commits, so there is nothing to snapshot from. */
	| "no-commits"
	/** The checkout has sparse checkout enabled, which this version does not support. */
	| "sparse-checkout"
	/** The worktree root lies inside a checkout of the repository. */
	| "root-inside-checkout";

export class ChildWorktreeError extends Error {
	readonly code: ChildWorktreeErrorCode;

	constructor(code: ChildWorktreeErrorCode, message: string) {
		super(message);
		this.name = "ChildWorktreeError";
		this.code = code;
	}
}
