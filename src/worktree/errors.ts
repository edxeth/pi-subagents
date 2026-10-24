/** Why a child worktree could not be prepared or used; callers branch on the code, users read the message. */
export type ChildWorktreeErrorCode =
	/** Git finds no repository at or above the folder. */
	| "not-a-repository"
	/** The folder does not exist. */
	| "folder-missing"
	/** The repository has no commits, so there is nothing to snapshot from. */
	| "no-commits"
	/** Git refuses or fails to read the repository (a broken `.git` link or config, an unsafe owner, a HEAD that names a missing commit). */
	| "repository-unreadable"
	/** The checkout has sparse checkout enabled, which this version does not support. */
	| "sparse-checkout"
	/** The worktree root lies inside a checkout of the repository. */
	| "root-inside-checkout"
	/** A records-folder file (`record.json` or `child.json`) is missing, unreadable, or not in the expected format. */
	| "malformed-record"
	/** The child's claim belongs to a holder that is running or not proven stopped. */
	| "claim-held"
	/** The claim has a missing or unreadable `owner.json`, or a leftover `takeover/` folder blocks it; a person must clear it. */
	| "claim-unreadable"
	/** A file that `.worktreeinclude` lists could not be read in the parent checkout. */
	| "include-unreadable"
	/** A `.worktreeinclude` destination is taken: the entry exists, or a folder on its way is a link or a file. */
	| "include-destination-conflict"
	/** A link copied for `.worktreeinclude` resolves into a protected root. */
	| "include-link-escapes"
	/** A copy made for `.worktreeinclude` shows as untracked in the child worktree, so a capture would save it. */
	| "include-untracked"
	/** The folder a new child worktree must go to already exists; it is never reused or touched. */
	| "worktree-folder-exists"
	/** The child branch a new child worktree must start already exists; it is never reused or deleted. */
	| "child-branch-exists"
	/** A failed creation could not remove everything it made; the message lists what stays. */
	| "rollback-incomplete"
	/** The child branch is checked out in another registered worktree; Git is never forced to check it out twice. */
	| "branch-checked-out";

export class ChildWorktreeError extends Error {
	readonly code: ChildWorktreeErrorCode;

	constructor(code: ChildWorktreeErrorCode, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "ChildWorktreeError";
		this.code = code;
	}
}
