/** Why a child worktree could not be prepared or used; callers branch on the code, users read the message. */
export type ChildWorktreeErrorCode =
	/** The folder is not inside a Git working tree (or does not exist). */
	| "not-a-repository"
	/** The repository has no commits, so there is nothing to snapshot from. */
	| "no-commits"
	/** The checkout has sparse checkout enabled, which this version does not support. */
	| "sparse-checkout"
	/** The worktree root lies inside a checkout of the repository. */
	| "root-inside-checkout"
	/** A records-folder file (`record.json` or `child.json`) is missing, unreadable, or not in the expected format. */
	| "malformed-record"
	/** The child's claim belongs to a holder that is running or not proven stopped. */
	| "claim-held"
	/** The claim has a missing or unreadable `owner.json`, or a leftover `takeover/` folder blocks it; a person must clear it. */
	| "claim-unreadable";

export class ChildWorktreeError extends Error {
	readonly code: ChildWorktreeErrorCode;

	constructor(code: ChildWorktreeErrorCode, message: string) {
		super(message);
		this.name = "ChildWorktreeError";
		this.code = code;
	}
}
