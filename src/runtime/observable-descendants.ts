import { inboxPathForSession, sessionPathForInbox } from "../session/inbox.ts";
import { type MemberRecord, memberIdForInbox, readMemberRecords, ROOT_MEMBER_ID } from "../session/tree-directory.ts";
import type { RunningSubagent } from "../types.ts";
import type { ObservedChild } from "./child-observation.ts";
import { directChildren } from "./observable-children.ts";
import { type ObserverView, observableMembers, resolveObservedMember } from "./observed-members.ts";
import { ownInboxPath } from "./parent-inbox.ts";
import { topLevelTreeDirectory } from "./tree-identity.ts";
import { isPidAlive } from "./pid-liveness.ts";
import { type FamilyMember, loadTreeMembers } from "./tree-members.ts";
import { launchedTreeDirectory } from "./tree-membership.ts";
import { parentIn, treePath, type TreeMember } from "./tree-view.ts";

/**
 * The members `subagent_status` shows through the tree directory (ADR 0006,
 * "Observation"; ticket 13): the observer's descendants at any depth. The
 * view joins the tree directory's member records with this process's running
 * direct children, so a direct child keeps the facts of its running record
 * (its run id, mode and start time) and a member below it is known from its
 * own record. Its state file and transcript sit beside the session path its
 * inbox names (`sessionPathForInbox`), also for a `no-session` member.
 *
 * Without a tree directory (messaging off, or a launch that passed none) there
 * is no view, and the tool shows the direct children only (ticket 09).
 */

export interface ObserverTree {
	view: ObserverView;
	/** The member records by id: their state and time tell a run's start. */
	records: ReadonlyMap<string, MemberRecord>;
}

/** The observer as its own runtime knows it: a subagent from its launch, the top-level session from its session. */
function observerSelf(env: NodeJS.ProcessEnv, sessionFile: string | undefined): TreeMember {
	const launched = env.PI_SUBAGENT_SESSION;
	const inbox = launched ? inboxPathForSession(launched) : ownInboxPath(sessionFile, env);

	return {
		id: launched ? memberIdForInbox(inbox) : ROOT_MEMBER_ID,
		aliases: [],
		name: launched ? env.PI_SUBAGENT_NAME || "subagent" : "root",
		agent: (launched && env.PI_SUBAGENT_AGENT) || undefined,
		inbox,
		parentInbox: (launched && env.PI_SUBAGENT_PARENT_INBOX) || undefined,
		root: !launched,
		sessionFile,
		running: true,
		verifier: false,
		messageTo: undefined,
		messageFrom: undefined,
	};
}

/** A running direct child as the tree view places it; a verified run is never one (`directChildren`). */
function familyMember(child: RunningSubagent): FamilyMember {
	return {
		runId: child.id,
		name: child.name,
		agent: child.agent,
		inbox: inboxPathForSession(child.sessionFile),
		sessionFile: child.noSession ? undefined : child.sessionFile,
		running: true,
		verifier: false,
		messageFrom: undefined,
	};
}

/**
 * The observer's tree, or undefined without a tree directory. `sessionFile` is
 * the observer's own, as Pi reports it; `lastNamed` what its names last
 * resolved to.
 */
export function loadObserverTree(
	env: NodeJS.ProcessEnv,
	sessionFile: string | undefined,
	lastNamed: ReadonlyMap<string, string>,
): ObserverTree | undefined {
	if (env.PI_SUBAGENT_DISABLE_MESSAGING === "1") return undefined;
	const directory = env.PI_SUBAGENT_SESSION ? launchedTreeDirectory(env) : topLevelTreeDirectory();

	if (!directory) return undefined;
	const self = observerSelf(env, sessionFile);

	const members = loadTreeMembers({
		directory,
		self,
		parent: undefined,
		children: directChildren().map(familyMember),
		alive: isPidAlive,
	});

	const records = new Map(readMemberRecords(directory).map((record) => [record.id, record]));

	return { view: { members, self, lastNamed }, records };
}

/**
 * The views' facts of a member below the observer, or undefined when no
 * session path is known for it. A running direct child keeps its running
 * record's facts.
 */
function observedMember(tree: ObserverTree, member: TreeMember): ObservedChild | undefined {
	const { members, self } = tree.view;
	const direct = member.parentInbox === self.inbox;

	const place = {
		path: treePath(members, member),
		alertsGoTo: direct ? undefined : (parentIn(members, member)?.name ?? "its parent"),
		exited: !member.running,
	};

	const running = directChildren().find((child) => inboxPathForSession(child.sessionFile) === member.inbox);

	if (running) {
		const { id, name, agent, mode, noSession, startTime, sessionFile } = running;

		return { id, name, agent, mode, noSession, startTime, sessionFile, place };
	}

	const sessionFile = member.sessionFile ?? sessionPathForInbox(member.inbox);

	if (sessionFile === undefined) return undefined;
	const record = tree.records.get(member.id);

	return {
		id: member.id,
		name: member.name,
		agent: member.agent,
		mode: undefined,
		noSession: member.sessionFile === undefined,
		// A running record is written when its run starts; an ended run's state file is the last one, whatever its age.
		startTime: record?.state === "running" ? record.updatedAt : 0,
		sessionFile,
		place,
	};
}

/**
 * The roster: the running members below the observer, its running direct
 * children first in launch order, then the rest by tree path.
 */
export function observableRoster(tree: ObserverTree): ObservedChild[] {
	const order = directChildren().map((child) => inboxPathForSession(child.sessionFile));

	const rank = (member: TreeMember) => {
		const index = order.indexOf(member.inbox);

		return index === -1 ? order.length : index;
	};

	return observableMembers(tree.view)
		.map((member, position) => ({ member, position, rank: rank(member) }))
		.toSorted((a, b) => a.rank - b.rank || a.position - b.position)
		.flatMap(({ member }) => observedMember(tree, member) ?? []);
}

/** A member `who` named: its views' facts, the name or path it was named by, and its member id. */
export type ObservedResolution =
	| { child: ObservedChild; byName: string | undefined; memberId: string; refusal?: undefined }
	| { refusal: string; child?: undefined; byName?: undefined; memberId?: undefined };

/** The member `who` names, when it is below the observer; otherwise the refusal. */
export function resolveObserved(tree: ObserverTree, who: string): ObservedResolution {
	const resolved = resolveObservedMember(tree.view, who);

	if (resolved.refusal !== undefined) return { refusal: resolved.refusal };
	const child = observedMember(tree, resolved.member);

	if (!child) {
		return {
			refusal: `Refused: no state file is known for ${resolved.member.name}: its inbox is not beside a session path.`,
		};
	}

	return { child, byName: resolved.byName, memberId: resolved.member.id };
}
