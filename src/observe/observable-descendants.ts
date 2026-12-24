import {
	childAgent,
	childName,
	childSessionFile,
	launchedParentInbox,
	launchedTreeDirectory,
	messagingOff,
} from "../launch/child-launch-env.ts";
import { inboxPathForSession, sessionPathForInbox } from "../messaging/inbox.ts";
import {
	type MemberRecord,
	memberIdForInbox,
	readMemberRecords,
	ROOT_MEMBER_ID,
} from "../messaging/tree/tree-directory.ts";
import type { RunningSubagent } from "../types.ts";
import type { ObservedChild } from "./child-state-health.ts";
import { directChildren } from "../child-run/observable-children.ts";
import { type ObserverView, observableMembers, resolveObservedMember } from "./observed-members.ts";
import { ownInboxPath } from "../messaging/parent-inbox.ts";
import { topLevelTreeDirectory } from "../messaging/tree/tree-identity.ts";
import { isPidAlive } from "../process/pid-liveness.ts";
import { type FamilyMember, loadTreeMembers } from "../messaging/tree/tree-members.ts";
import { parentIn, treePath, type TreeMember } from "../messaging/tree/tree-view.ts";

export interface ObserverTree {
	view: ObserverView;
	records: ReadonlyMap<string, MemberRecord>;
}

function observerSelf(env: NodeJS.ProcessEnv, sessionFile: string | undefined) {
	const launched = childSessionFile(env);
	const inbox = launched ? inboxPathForSession(launched) : ownInboxPath(sessionFile, env);

	return {
		id: launched ? memberIdForInbox(inbox) : ROOT_MEMBER_ID,
		aliases: [],
		name: launched ? childName(env) : "root",
		agent: launched ? childAgent(env) : undefined,
		inbox,
		parentInbox: launched ? launchedParentInbox(env) : undefined,
		root: !launched,
		sessionFile,
		running: true,
		verifier: false,
		messageTo: undefined,
		messageFrom: undefined,
	} satisfies TreeMember;
}

function familyMember(child: RunningSubagent) {
	return {
		runId: child.id,
		name: child.name,
		agent: child.agent,
		inbox: inboxPathForSession(child.sessionFile),
		sessionFile: child.noSession ? undefined : child.sessionFile,
		running: true,
		verifier: false,
		messageFrom: undefined,
	} satisfies FamilyMember;
}

export function loadObserverTree(
	env: NodeJS.ProcessEnv,
	sessionFile: string | undefined,
	lastNamed: ReadonlyMap<string, string>,
) {
	if (messagingOff(env)) return undefined;
	const directory = childSessionFile(env) ? launchedTreeDirectory(env) : topLevelTreeDirectory();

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

	return { view: { members, self, lastNamed }, records } satisfies ObserverTree | undefined;
}

export function observedMember(tree: ObserverTree, member: TreeMember) {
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

		return { id, name, agent, mode, noSession, startTime, sessionFile, place } satisfies ObservedChild | undefined;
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
		startTime: record?.state === "running" ? record.updatedAt : 0,
		sessionFile,
		place,
	} satisfies ObservedChild | undefined;
}

export function observableRoster(tree: ObserverTree) {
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

type ObservedResolution =
	| { child: ObservedChild; byName: string | undefined; memberId: string; refusal?: undefined }
	| { refusal: string; child?: undefined; byName?: undefined; memberId?: undefined };

export function resolveObserved(tree: ObserverTree, who: string) {
	const resolved = resolveObservedMember(tree.view, who);

	if (resolved.refusal !== undefined) return { refusal: resolved.refusal } satisfies ObservedResolution;
	const child = observedMember(tree, resolved.member);

	if (!child) {
		return {
			refusal: `Refused: no state file is known for ${resolved.member.name}: its inbox is not beside a session path.`,
		} satisfies ObservedResolution;
	}

	return { child, byName: resolved.byName, memberId: resolved.member.id } satisfies ObservedResolution;
}
