import { parseMessageRule } from "../agents/message-rule-syntax.ts";
import { launchedRule } from "./message-rules.ts";
import { type MemberRecord, memberIdForInbox, readMemberRecords, ROOT_MEMBER_ID } from "../session/tree-directory.ts";
import type { TreeMember } from "./tree-view.ts";

/**
 * Load one session's view of its tree (`tree-view.ts`): the records of the
 * tree directory, then what this session's own runtime knows, which wins
 * where they overlap: itself, the parent its launch named, and the children
 * its registry runs or ran (`message-family.ts`). A session without a
 * directory (messaging from before ticket 12, or a launch that passed none)
 * still knows that family.
 *
 * Typebox-free: the child extension graph loads it.
 */

/** A child this session launched, from its running or completed registry. */
export interface FamilyMember {
	/** The run id the launch or resume reported. */
	runId: string;
	name: string;
	agent: string | undefined;
	inbox: string;
	/** Undefined for a `no-session` child, which nothing can resume. */
	sessionFile: string | undefined;
	running: boolean;
	verifier: boolean;
	/** The rule text its launch metadata records; undefined is the default. */
	messageFrom: string | undefined;
}

export interface TreeSources {
	/** The tree directory; undefined when this session has none. */
	directory: string | undefined;
	/** This session as it knows itself. */
	self: TreeMember;
	/** The parent its launch named, by inbox and agent ("" for the top-level session). */
	parent: { inbox: string; agent: string | undefined } | undefined;
	children: readonly FamilyMember[];
	/** Process liveness; a "running" record whose process is gone is exited. */
	alive: (pid: number) => boolean;
}

/** True while a process with this id exists. Same user, so a permission error still means it exists. */
export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

/** A rule a record holds; one this version cannot read leaves the rule unknown, which only the receiver then checks. */
function readRule(text: string): TreeMember["messageFrom"] {
	try {
		return parseMessageRule(text);
	} catch {
		return undefined;
	}
}

function fromRecord(record: MemberRecord, alive: (pid: number) => boolean): TreeMember {
	return {
		id: record.id,
		aliases: [],
		name: record.name,
		agent: record.agent,
		inbox: record.inbox,
		parentInbox: record.parentInbox,
		root: record.id === ROOT_MEMBER_ID,
		sessionFile: record.sessionFile,
		running: record.state === "running" && alive(record.pid),
		verifier: false,
		messageTo: readRule(record.messageTo),
		messageFrom: readRule(record.messageFrom),
	};
}

/** The parent as its launch names it, when no record of it exists yet. */
function launchedParent(parent: NonNullable<TreeSources["parent"]>): TreeMember {
	const root = parent.agent === "";

	return {
		id: root ? ROOT_MEMBER_ID : memberIdForInbox(parent.inbox),
		aliases: [],
		name: root ? "root" : "parent",
		agent: parent.agent || undefined,
		inbox: parent.inbox,
		parentInbox: undefined,
		root,
		sessionFile: undefined,
		// The parent launched or resumed this session; its state is its own runtime's to say.
		running: true,
		verifier: false,
		messageTo: undefined,
		messageFrom: undefined,
	};
}

function fromFamily(child: FamilyMember, parentInbox: string, known: TreeMember | undefined): TreeMember {
	return {
		id: known?.id ?? memberIdForInbox(child.inbox),
		aliases: [child.runId, ...(known?.aliases ?? [])],
		name: child.name,
		agent: child.agent,
		inbox: child.inbox,
		parentInbox,
		root: false,
		sessionFile: child.sessionFile,
		running: child.running,
		verifier: child.verifier,
		messageTo: known?.messageTo,
		// The rule the child launched with, from its launch record; never the agent file's current text.
		messageFrom: launchedRule(child.messageFrom),
	};
}

/** The members the tree directory records, and nothing this session adds. */
export function directoryMembers(directory: string, alive: (pid: number) => boolean): TreeMember[] {
	return readMemberRecords(directory).map((record) => fromRecord(record, alive));
}

export function loadTreeMembers(sources: TreeSources): TreeMember[] {
	const byInbox = new Map<string, TreeMember>();

	if (sources.directory) {
		for (const member of directoryMembers(sources.directory, sources.alive)) byInbox.set(member.inbox, member);
	}

	byInbox.set(sources.self.inbox, sources.self);
	const { parent } = sources;

	if (parent && !byInbox.has(parent.inbox)) byInbox.set(parent.inbox, launchedParent(parent));

	// Running children first, so a child resumed in this process is running whatever an older result says.
	const children = [...sources.children].toSorted((a, b) => Number(b.running) - Number(a.running));

	const placed = new Set<string>();

	for (const child of children) {
		const known = byInbox.get(child.inbox);

		// Another run of a child already placed: keep the running one and add its run id.
		if (known && placed.has(child.inbox)) {
			byInbox.set(child.inbox, { ...known, aliases: [...known.aliases, child.runId] });
			continue;
		}

		placed.add(child.inbox);
		byInbox.set(child.inbox, fromFamily(child, sources.self.inbox, known));
	}

	return [...byInbox.values()];
}
