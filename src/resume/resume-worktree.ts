import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";
import { ChildMayHaveStartedError } from "../worktree/lifecycle/worktree-launch.ts";
import {
	type PreparedWorktreeResume,
	prepareWorktreeResume,
	type WorktreeResumeParent,
} from "../worktree/lifecycle/worktree-resume.ts";

export class ChildNotStartedError extends Error {}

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

async function deliverIntoWorktree(worktree: PreparedWorktreeResume, deliver: () => Promise<void>) {
	await worktree.invalidateChildIdentity();

	try {
		await deliver();
	} catch (error) {
		if (error instanceof ChildNotStartedError) throw error;

		const { worktreePath, branch } = worktree.worktree.record;
		const reason = error instanceof Error ? error.message : String(error);

		throw new ChildMayHaveStartedError(
			`${reason}; the resumed child may have started, so its worktree ${worktreePath}, the branch ${branch}, and the records in ${worktree.worktree.recordsFolder} are kept, not proven stopped, until the child records its identity`,
			{ cause: error },
		);
	}
}

type DeliverChild = (deliver: () => Promise<void>) => Promise<void>;

export async function startInResumedWorktree<T>(
	worktree: PreparedWorktreeResume | undefined,
	start: (deliverChild: DeliverChild) => Promise<T>,
) {
	if (!worktree) return start((deliver) => deliver());

	try {
		return await start((deliver) => deliverIntoWorktree(worktree, deliver));
	} catch (error) {
		if (error instanceof ChildMayHaveStartedError) {
			await worktree.releaseAfterUncertainStart();

			throw error;
		}

		try {
			await worktree.abandon();
		} catch (cleanup) {
			const failure = cleanup instanceof Error ? cleanup.message : String(cleanup);

			throw new Error(
				`${error instanceof Error ? error.message : String(error)}; giving the child worktree back also failed: ${failure}`,
				{ cause: cleanup },
			);
		}

		throw error;
	}
}
