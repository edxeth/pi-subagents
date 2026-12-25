import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";
import {
	type DeliverChild,
	type PreparedWorktreeResume,
	prepareWorktreeResume,
	type WorktreeResumeParent,
} from "../worktree/lifecycle/worktree-resume.ts";

export async function prepareResumedWorktree(
	sessionFile: string,
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	parent: WorktreeResumeParent | undefined,
) {
	const metadata = invocationMetadata?.worktree;

	if (!metadata) return { invocationMetadata, worktree: undefined };

	const worktree = await prepareWorktreeResume({
		sessionFile,
		metadata,
		agent: invocationMetadata.agent,
		parent,
	});

	if (worktree.metadata.snapshotCommit === metadata.snapshotCommit) return { invocationMetadata, worktree };

	return { invocationMetadata: { ...invocationMetadata, worktree: worktree.metadata }, worktree };
}

export async function startInResumedWorktree<T>(
	worktree: PreparedWorktreeResume | undefined,
	start: (deliverChild: DeliverChild) => Promise<T>,
) {
	return worktree ? worktree.start(start) : start((deliver) => deliver());
}
