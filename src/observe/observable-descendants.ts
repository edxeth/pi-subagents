import { inboxPathForSession, sessionPathForInbox } from "../messaging/inbox.ts";
import {
	type AddressingWords,
	describeTreeMember,
	reachableList,
	resolveTreeAddress,
	type TreeAddressing,
	type TreeResolution,
} from "../messaging/tree/tree-addressing.ts";
import { type MemberRecord, readMemberRecords } from "../messaging/tree/tree-directory.ts";
import type { RunningSubagent } from "../types.ts";
import type { ObservedChild } from "./child-state-health.ts";
import { directChildren } from "../child-run/observable-children.ts";
import { ownTreeDirectory } from "../messaging/tree/tree-identity.ts";
import { type FamilyMember, loadTreeMembers } from "../messaging/tree/tree-members.ts";
import { ownTreeMember } from "../messaging/tree/tree-membership.ts";
import { isDescendantOf, parentIn, treePath, type TreeMember } from "../messaging/tree/tree-view.ts";

export interface ObserverView {
	members: readonly TreeMember[];
	self: TreeMember;
	lastNamed: ReadonlyMap<string, string>;
}

const OBSERVATION_WORDS: AddressingWords = {
	verb: "observe",
	noneAllowed: "none of them is below you",
	pastVerb: "observed",
	notSelf: "you observe only the members below you",
};

const DESCENDANT_RULE = "a member observes only its own descendants (its children, their children and deeper)";

function addressingOf(view: ObserverView) {
	const members = view.members.filter((member) => !member.verifier);

	return {
		members,
		self: view.self,
		lastNamed: view.lastNamed,
		reachable: (member) => isDescendantOf(members, view.self, member),
		words: OBSERVATION_WORDS,
	} satisfies TreeAddressing;
}

function byCodePoint(a: string, b: string) {
	return a < b ? -1 : a > b ? 1 : 0;
}

export function observableMembers(view: ObserverView) {
	const addressing = addressingOf(view);
	const { members, self } = addressing;

	return members
		.filter((member) => member.running && addressing.reachable(member))
		.map((member) => ({
			member,
			rank: member.parentInbox === self.inbox ? 0 : 1,
			path: treePath(members, member) ?? "",
		}))
		.toSorted((a, b) => a.rank - b.rank || byCodePoint(a.path, b.path) || byCodePoint(a.member.id, b.member.id))
		.map(({ member }) => member);
}

export function resolveObservedMember(view: ObserverView, who: string) {
	const addressing = addressingOf(view);
	const resolved = resolveTreeAddress(addressing, who);

	if (resolved.member === undefined || addressing.reachable(resolved.member)) return resolved;

	return {
		refusal: `Refused: ${describeTreeMember(addressing.members, resolved.member)} is not below you in the tree: ${DESCENDANT_RULE}. You can observe: ${reachableList(addressing)}.`,
	} satisfies TreeResolution;
}

export interface ObserverTree {
	view: ObserverView;
	records: ReadonlyMap<string, MemberRecord>;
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
	const directory = ownTreeDirectory(env);

	if (!directory) return undefined;
	const self = ownTreeMember(env, sessionFile);

	const members = loadTreeMembers({
		directory,
		self,
		parent: undefined,
		children: directChildren().map(familyMember),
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
