/**
 * The version-4 parts of the verified-run record (plan decision 16): the one
 * launch snapshot every attempt starts from, what each attempt's capture did,
 * and the winner's handoff. `types.ts` owns the record; these types name the
 * parts that the child-worktree mechanism fills in.
 */

/** The one launch snapshot of a version-4 run. */
export interface VerifiedRunLaunchSnapshot {
	/** The snapshot commit of the parent checkout, taken by the parent before the supervisor started. */
	commit: string;
	/** Real path of the repository's Git common dir, which holds the attempts' records folders. */
	commonDir: string;
	/** The worktree root the attempts' folders are created under. */
	worktreeRoot: string;
	/** The launch cwd below the parent checkout's top level; each attempt runs in `<worktree>/<relativeCwd>`. */
	relativeCwd: string;
}

/** The capture an attempt got when it stopped, on its attempt branch; its folder stays until the run is final. */
export interface VerifiedAttemptStopCapture {
	commit: string;
	tree: string;
	/** The capture tree differs from the launch snapshot's tree. */
	changed: boolean;
}

/** What the final capture of one attempt did, once its run was final. */
export interface VerifiedAttemptCapture {
	index: number;
	branch: string;
	worktree: string;
	/** removed: saved on its branch and the folder is gone; kept: the folder stays (reason); rescued: saved on a rescue branch, the folder stays. */
	outcome: "removed" | "kept" | "rescued";
	/** The last capture commit on the attempt branch (the rescue commit for a rescue); null when nothing was captured. */
	captureCommit: string | null;
	rescueBranch: string | null;
	reason: string | null;
}

/** The winner's handoff: the decision 4 block for the winner's branch. */
export interface VerifiedRunHandoff {
	branch: string;
	snapshotCommit: string;
	captureCommit: string;
	/** The rendered block appended after the winner's report. */
	text: string;
	/** The winner's branch differs from the launch snapshot. */
	hasChanges: boolean;
}
