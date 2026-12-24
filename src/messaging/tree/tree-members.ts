import { parseMessageRule } from "../../agents/message-rule-syntax.ts";
import { launchedRule } from "../message-rules.ts";
import { type MemberRecord, memberIdForInbox, readMemberRecords, ROOT_MEMBER_ID } from "./tree-directory.ts";
import type { ProcessLivenessReader } from "../../process/process-liveness-rows.ts";
import type { TreeMember } from "./tree-view.ts";

export interface FamilyMember {
	runId: string;
	name: string;
	agent: string | undefined;
	inbox: string;
	sessionFile: string | undefined;
	running: boolean;
	verifier: boolean;
	messageFrom: string | undefined;
}

export interface TreeSources {
	directory: string | undefined;
	self: TreeMember;
	parent: { inbox: string; agent: string | undefined } | undefined;
	children: readonly FamilyMember[];
	alive: (pid: number) => boolean;
}

function readRule(text: string) {
	try {
		return parseMessageRule(text);
	} catch {
		return undefined;
	}
}

function fromRecord(record: MemberRecord, alive: (pid: number) => boolean) {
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
	} satisfies TreeMember;
}

function launchedParent(parent: NonNullable<TreeSources["parent"]>) {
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
		running: true,
		verifier: false,
		messageTo: undefined,
		messageFrom: undefined,
	} satisfies TreeMember;
}

function fromFamily(child: FamilyMember, parentInbox: string, known: TreeMember | undefined) {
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
		messageFrom: launchedRule(child.messageFrom),
	} satisfies TreeMember;
}

export function directoryMembers(directory: string, alive: (pid: number) => boolean) {
	return readMemberRecords(directory).map((record) => fromRecord(record, alive));
}

const START_SLACK_MS = 2000;

// WARNING: a record outlives its process, and the kernel reuses pids: a process counts only when it started before its record was written, is no zombie, and ps lists it; a table that cannot be read counts every candidate, which errs toward waiting.
export async function countLiveChildRecords(directory: string | undefined, readRows: ProcessLivenessReader) {
	if (!directory) return 0;

	const candidates = readMemberRecords(directory).filter(
		(record) => record.id !== ROOT_MEMBER_ID && record.state === "running",
	);

	if (candidates.length === 0) return 0;
	const rows = await readRows([...new Set(candidates.map((record) => record.pid))]);

	if (!rows) return candidates.length;
	const byPid = new Map(rows.map((row) => [row.pid, row]));

	return candidates.filter((record) => {
		const row = byPid.get(record.pid);

		return row !== undefined && !row.zombie && row.startedAt <= record.updatedAt + START_SLACK_MS;
	}).length;
}

export function loadTreeMembers(sources: TreeSources) {
	const byInbox = new Map<string, TreeMember>();

	if (sources.directory) {
		for (const member of directoryMembers(sources.directory, sources.alive)) byInbox.set(member.inbox, member);
	}

	byInbox.set(sources.self.inbox, sources.self);
	const { parent } = sources;

	if (parent && !byInbox.has(parent.inbox)) byInbox.set(parent.inbox, launchedParent(parent));

	const children = [...sources.children].toSorted((a, b) => Number(b.running) - Number(a.running));

	const placed = new Set<string>();

	for (const child of children) {
		const known = byInbox.get(child.inbox);

		if (known && placed.has(child.inbox)) {
			byInbox.set(child.inbox, { ...known, aliases: [...known.aliases, child.runId] });
			continue;
		}

		placed.add(child.inbox);
		byInbox.set(child.inbox, fromFamily(child, sources.self.inbox, known));
	}

	return [...byInbox.values()];
}
