import { rootOwnerPid } from "../session/root-owner.ts";
import { readMemberRecords, ROOT_MEMBER_ID } from "../session/tree-directory.ts";
import { parentProcessGone } from "./parent-process.ts";
import { launchedTreeDirectory } from "./tree-membership.ts";
import { isProcessAlive } from "./tree-members.ts";

/**
 * Whether a child's parent session has no running process that could answer
 * its question live (ADR 0006, "Questions", check 4; ticket 12 review round
 * 4). The process that launched the child is not the only one: a resume, or
 * a second process that took the session over (`src/session/root-owner.ts`),
 * runs that session now and receives its children's letters through the tree
 * directory. So the parent's member decides:
 *
 * - its record runs in a live process: not gone;
 * - the top-level session: also not gone while a live process holds the claim
 *   on its messages;
 * - otherwise (exited, or a crashed process): gone.
 *
 * Only when the tree directory has no record of the parent (no tree
 * directory, messaging off for the tree, a launch from before the directory)
 * is the launcher's pid the evidence (`parent-process.ts`).
 *
 * The check runs when the child asks (`src/runtime/question-sender.ts`) and,
 * through `parent-presence-watch.ts`, every few seconds while the child waits
 * for the answer.
 *
 * Typebox-free: it runs in the child extension graph.
 */
export function parentSessionGone(
	directory: string | undefined,
	parentInbox: string | undefined,
	env: NodeJS.ProcessEnv,
): boolean {
	const record =
		directory && parentInbox ? readMemberRecords(directory).find((member) => member.inbox === parentInbox) : undefined;

	if (!directory || !record) return parentProcessGone(env);

	if (record.state === "running" && isProcessAlive(record.pid)) return false;

	if (record.id !== ROOT_MEMBER_ID) return true;
	const owner = rootOwnerPid(directory);

	return owner === undefined || !isProcessAlive(owner);
}

/** The check for the parent this child launched with, as its environment names it: the tree directory and the parent's inbox. */
export function launchedParentGone(env: NodeJS.ProcessEnv): () => boolean {
	const directory = launchedTreeDirectory(env);
	const parentInbox = env.PI_SUBAGENT_PARENT_INBOX || undefined;

	return () => parentSessionGone(directory, parentInbox, env);
}
