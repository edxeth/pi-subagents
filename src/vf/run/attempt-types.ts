export interface VerifiedRunLaunchSnapshot {
	commit: string;
	commonDir: string;
	worktreeRoot: string;
	relativeCwd: string;
}

export interface VerifiedAttemptStopCapture {
	commit: string;
	tree: string;
	changed: boolean;
}

export interface VerifiedAttemptCapture {
	index: number;
	branch: string;
	worktree: string;
	outcome: "removed" | "kept" | "rescued";
	captureCommit: string | null;
	rescueBranch: string | null;
	reason: string | null;
}

export interface VerifiedRunHandoff {
	branch: string;
	snapshotCommit: string;
	captureCommit: string;
	text: string;
	hasChanges: boolean;
}
