import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { SWARM_CONTINUE_MESSAGE_TYPE, SWARM_CONTINUE_STALE_MESSAGE_TYPE } from "./swarm-message-types.ts";
import { isSwarmStart } from "./swarm-state.ts";

const SWARM_CONTINUE_VERSION = 1;

const SWARM_CONTINUE_SCHEMA = Type.Object({
	version: Type.Literal(SWARM_CONTINUE_VERSION),
	boardFile: Type.String(),
	states: Type.Array(Type.String()),
});

const OPEN_STATES = ["todo", "running", "failed"] as const;

export const SWARM_CONTINUE_STALE_ENTRY_TYPE = "pi-subagents:swarm-continue-void";

const SWARM_CONTINUE_STALE_VERSION = 1;

const SWARM_CONTINUE_STALE_SCHEMA = Type.Object({
	version: Type.Literal(SWARM_CONTINUE_STALE_VERSION),
	timestamp: Type.Number(),
});

const SWARM_CONTINUE_STALE_TEXT =
	"The swarm reminder above no longer applies: swarm mode is off, the board is finished, or another swarm is active now. Do not act on it; reply in one line and end your turn.";

function sameStates(a: readonly string[], b: readonly string[]) {
	return a.length === b.length && a.every((state, index) => state === b[index]);
}

interface CustomMessageLike {
	customType?: string;
	details?: unknown;
}

export function readContinueDetails(message: CustomMessageLike) {
	if (message.customType !== SWARM_CONTINUE_MESSAGE_TYPE || !Value.Check(SWARM_CONTINUE_SCHEMA, message.details)) {
		return undefined;
	}

	return message.details;
}

// WARNING: the continuation message is its own record, so a crash before Pi stores it spends no ask; every ask since the swarm started counts, so a lead that moves rows back and forth is not asked again, and a board recreated at the same path starts fresh.
export function hasContinuedBoardState(branch: readonly SessionEntry[], boardFile: string, states: readonly string[]) {
	return branch.slice(branch.findLastIndex(isSwarmStart) + 1).some((entry) => {
		if (entry.type !== "custom_message") return false;
		const details = readContinueDetails(entry);

		return details !== undefined && details.boardFile === boardFile && sameStates(details.states, states);
	});
}

// WARNING: never call a child lost: one that outlived a crash of the lead can run without any record this process can see.
function continueText(boardFile: string, states: readonly string[]) {
	const counts = OPEN_STATES.flatMap((open) => {
		const count = states.filter((state) => state === open).length;

		return count > 0 ? [`${count} ${open}`] : [];
	});

	const runningRows = states.includes("running")
		? " No subagent that this Pi process started still runs: check that a running row's child ended before you resume it with subagent_resume or relaunch it."
		: "";

	return `The swarm board ${boardFile} is not finished: ${counts.join(", ")}.${runningRows} Go on with the open rows, or mark a row dropped with the reason. If you need the user, ask and end your turn.`;
}

export function swarmContinueMessage(boardFile: string, states: readonly string[]) {
	return {
		customType: SWARM_CONTINUE_MESSAGE_TYPE,
		content: continueText(boardFile, states),
		display: true,
		details: { version: SWARM_CONTINUE_VERSION, boardFile, states: [...states] },
	};
}

export function staleAskRecord(timestamp: number) {
	return { version: SWARM_CONTINUE_STALE_VERSION, timestamp };
}

export function staleAskTimestamps(branch: readonly SessionEntry[]) {
	const timestamps = new Set<number>();

	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== SWARM_CONTINUE_STALE_ENTRY_TYPE) continue;

		if (Value.Check(SWARM_CONTINUE_STALE_SCHEMA, entry.data)) timestamps.add(entry.data.timestamp);
	}

	return timestamps;
}

export function isStaleAsk(
	message: { role: string; customType?: string; timestamp?: number },
	stale: ReadonlySet<number>,
) {
	return (
		message.role === "custom" &&
		message.customType === SWARM_CONTINUE_MESSAGE_TYPE &&
		message.timestamp !== undefined &&
		stale.has(message.timestamp)
	);
}

export function staleAskNote(timestamp: number) {
	return {
		role: "custom" as const,
		customType: SWARM_CONTINUE_STALE_MESSAGE_TYPE,
		content: SWARM_CONTINUE_STALE_TEXT,
		display: false,
		timestamp,
	};
}
