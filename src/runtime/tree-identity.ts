import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSessionArtifactDir } from "../artifact-storage.ts";
import { claimRootOwnership, holdsRootOwnership, releaseRootOwnership, type RootGrant } from "../session/root-owner.ts";
import { readMemberRecords, ROOT_MEMBER_ID } from "../session/tree-directory.ts";
import { ownInboxPath, parentInboxSlot } from "./parent-inbox.ts";
import { isProcessAlive } from "./tree-members.ts";
import { launchedTreeDirectory, type OwnMember, writeOwnRecord } from "./tree-membership.ts";

/**
 * Which tree directory a session belongs to (ADR 0006, "Identity"; ticket 12),
 * and the value of `PI_SUBAGENT_TREE_DIR` it passes to the children it
 * launches or resumes.
 *
 * - The tree of a top-level session with a session file is
 *   `<artifact folder of the session>/tree`: the folder `src/artifact-storage.ts`
 *   names after the session id, which the session file's header keeps. So a
 *   resumed top-level session rejoins its tree and its earlier children stay
 *   addressable, and a `/new` or a `/resume` of another session starts or
 *   rejoins that session's tree.
 * - A top-level session without a session file gets a private temporary
 *   folder, one per process, removed when the process quits: it cannot rejoin.
 * - A subagent belongs to the tree its launch named and passes it on.
 *
 * The top-level session writes its own record (member id `root`) when it opens
 * the tree for its first launch, or at session start when its tree already has
 * members, and marks it exited when the session ends (quit, `/new`, `/resume`;
 * not a reload).
 *
 * Only the process that owns the session's messages does that, reads the
 * session's inbox and sends from it (`src/session/root-owner.ts`): Pi lets a
 * second process open the same session while the first one lives. The second
 * process still passes the tree to the children it launches, since they are
 * the session's children, but writes no root record and starts no receiver.
 * Once the owner's process is gone, the next claim takes the session over:
 * a session start, a launch, or a send of a process that has the session
 * open. A claim this process did not hold before makes it the session's
 * member at once, as its start or first launch does: it writes the root
 * record and starts the receiver, which recovers the letters the old owner
 * had claimed.
 */

const TREE_FOLDER = "tree";

const TEMPORARY_TREE_PREFIX = "pi-subagents-tree-";

const TEMPORARY_TREE_RANDOM_BYTES = 8;

const PRIVATE_FOLDER_MODE = 0o700;

/** Per process, kept across `/reload`. */
interface TopLevelTreeSlot {
	/** The tree of the current top-level session; undefined before its session start or with messaging off. */
	directory: string | undefined;
	own: OwnMember | undefined;
	/** True while the record in `directory` says this session runs. */
	joined: boolean;
	/** This process's claim on the session whose tree is `directory`. */
	owner: { directory: string; grant: RootGrant } | undefined;
	/** The live process that owned the session at the last claim this process lost. */
	otherOwner: number | undefined;
	/** The per-process tree of a session without a file, once created. */
	temporary: string | undefined;
}

declare global {
	/** Versioned like `piSubagentsParentInboxV1`: the runtimes before and after a reload share it. */
	var piSubagentsTopLevelTreeV1: TopLevelTreeSlot | undefined;
}

function slot(): TopLevelTreeSlot {
	return (globalThis.piSubagentsTopLevelTreeV1 ??= {
		directory: undefined,
		own: undefined,
		joined: false,
		owner: undefined,
		otherOwner: undefined,
		temporary: undefined,
	});
}

/**
 * Claim the current session's messages for this process, unless a live other
 * process owns them; true when this process owns them.
 */
export function claimTopLevelSession(): boolean {
	const current = slot();
	const { directory, own, owner } = current;

	if (!directory || !own) return false;

	// The grant kept across a reload, while its token is still in the lock.
	if (owner?.directory === directory && holdsRootOwnership(directory, owner.grant)) return true;
	const ownership = claimRootOwnership(directory, { pid: process.pid, alive: isProcessAlive });

	if (!ownership.owned) {
		current.owner = undefined;
		current.otherOwner = ownership.pid;

		return false;
	}

	current.owner = { directory, grant: ownership.grant };
	current.otherOwner = undefined;
	becomeMember(directory, own);

	return true;
}

/**
 * This process has just claimed the session (at a session start, a launch or
 * a send): join a tree with members and start the receiver a session with
 * children needs, as a session start and a launch do. Both steps are
 * idempotent: a joined session writes no second record, and a running
 * receiver ignores another start. During a session start `startReceiver` is
 * not set yet, and the receiver's own start at session start follows.
 */
function becomeMember(directory: string, own: OwnMember): void {
	const hasMembers = readMemberRecords(directory).length > 0;

	if (hasMembers) joinTree(directory, own);
	const inbox = parentInboxSlot();

	if (hasMembers || inbox.receiverWanted) inbox.startReceiver?.();
}

/**
 * The refusal for a send from a session another live process owns; undefined
 * when this process owns it, or before a session start bound a tree.
 */
export function topLevelOwnershipRefusal(): string | undefined {
	if (!slot().directory || claimTopLevelSession()) return undefined;

	return `Refused: another live process (pid ${slot().otherOwner}) has this session open and owns its messages; send from that process.`;
}

function temporaryTree(): string {
	const current = slot();

	if (current.temporary === undefined) {
		const path = join(
			tmpdir(),
			`${TEMPORARY_TREE_PREFIX}${process.pid}-${randomBytes(TEMPORARY_TREE_RANDOM_BYTES).toString("hex")}`,
		);

		// Not recursive: a folder someone else created first is refused rather than shared.
		mkdirSync(path, { mode: PRIVATE_FOLDER_MODE });
		current.temporary = path;
	}

	return current.temporary;
}

function joinTree(directory: string, own: OwnMember): void {
	if (slot().joined) return;
	writeOwnRecord(directory, own, "running");
	slot().joined = true;
}

/** At the top-level session's start: name its tree, and rejoin it when it already has members. */
export function bindTopLevelTree(ctx: ExtensionContext, env: NodeJS.ProcessEnv): void {
	const current = slot();
	const sessionFile = ctx.sessionManager.getSessionFile() ?? undefined;

	const directory = sessionFile
		? join(getSessionArtifactDir(ctx.cwd, ctx.sessionManager.getSessionId()), TREE_FOLDER)
		: temporaryTree();

	current.directory = directory;
	current.own = {
		id: ROOT_MEMBER_ID,
		name: "root",
		agent: undefined,
		inbox: ownInboxPath(sessionFile, env),
		parentInbox: undefined,
		sessionFile,
		cwd: ctx.cwd,
		messageTo: "all",
		messageFrom: "all",
	};
	current.joined = false;

	if (readMemberRecords(directory).length > 0 && claimTopLevelSession()) joinTree(directory, current.own);
}

/** Whether the current top-level session's record in its tree says it runs: it launched, or it rejoined a tree with members. */
export function topLevelTreeJoined(): boolean {
	return slot().joined;
}

/** The tree directory of the current top-level session, for its receiver and its tool. */
export function topLevelTreeDirectory(): string | undefined {
	return slot().directory;
}

/**
 * The `PI_SUBAGENT_TREE_DIR` for a child this session launches or resumes: a
 * subagent passes on the tree its launch named; the top-level session opens
 * its own and writes its record the first time. Empty with messaging off.
 */
export function openTreeDirectory(env: NodeJS.ProcessEnv = process.env): string {
	if (env.PI_SUBAGENT_DISABLE_MESSAGING === "1") return "";

	if (env.PI_SUBAGENT_SESSION) return launchedTreeDirectory(env) ?? "";
	const current = slot();

	if (!current.directory || !current.own) return "";

	if (!current.joined && claimTopLevelSession()) joinTree(current.directory, current.own);

	return current.directory;
}

/** The top-level session ends: its record says exited unless a reload keeps it; a quit removes a temporary tree. */
export function leaveTopLevelTree(reason: "quit" | "reload" | "new" | "resume" | "fork"): void {
	const current = slot();

	if (reason === "reload") return;

	const { owner } = current;

	if (owner && holdsRootOwnership(owner.directory, owner.grant)) {
		if (current.joined && current.own) writeOwnRecord(owner.directory, current.own, "exited");
		releaseRootOwnership(owner.directory, owner.grant);
	}

	current.joined = false;
	current.owner = undefined;
	current.directory = undefined;

	if (reason === "quit" && current.temporary) {
		rmSync(current.temporary, { recursive: true, force: true });
		current.temporary = undefined;
	}
}
