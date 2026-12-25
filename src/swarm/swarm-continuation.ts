import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { countOpenRows, DROPPED_STATE, readBoardProgress, RUNNING_STATE, type SwarmPaths } from "./swarm-board.ts";
import { SWARM_ENTRY_TYPE, SWARM_MESSAGE_TYPE } from "../session/swarm-entry-types.ts";
import { isSwarmStart } from "./swarm-state.ts";
import { SUBAGENT_RESUME_TOOL_NAME } from "../tools/tool-names.ts";

const ASK_VERSION = 1;

const ASK_SCHEMA = Type.Object({
	version: Type.Literal(ASK_VERSION),
	boardFile: Type.String(),
	states: Type.Array(Type.String()),
});

const STALE_ASK_VERSION = 1;

const STALE_ASK_SCHEMA = Type.Object({
	version: Type.Literal(STALE_ASK_VERSION),
	timestamp: Type.Number(),
});

const STALE_ASK_TEXT =
	"The swarm reminder above no longer applies: swarm mode is off, the board is finished, or another swarm is active now. Do not act on it; reply in one line and end your turn.";

interface CustomMessageLike {
	customType?: string;
	details?: unknown;
}

interface ContextMessageLike extends CustomMessageLike {
	role: string;
	timestamp?: number;
}

function readAsk(message: CustomMessageLike) {
	if (message.customType !== SWARM_MESSAGE_TYPE.ask || !Value.Check(ASK_SCHEMA, message.details)) return undefined;

	return message.details;
}

function askKey(ask: { boardFile: string; states: readonly string[] }) {
	return JSON.stringify([ask.boardFile, ask.states]);
}

// WARNING: the stored ask is its own record, so a crash before Pi stores it spends no ask; every ask since the swarm started counts, so a lead that moves rows back and forth is not asked again, and a board recreated at the same path starts fresh.
function wasAsked(branch: readonly SessionEntry[], key: string) {
	return branch.slice(branch.findLastIndex(isSwarmStart) + 1).some((entry) => {
		const ask = entry.type === "custom_message" ? readAsk(entry) : undefined;

		return ask !== undefined && askKey(ask) === key;
	});
}

// WARNING: never call a child lost: one that outlived a crash of the lead can run without any record this process can see.
function askText(boardFile: string, states: readonly string[]) {
	const runningRows = states.includes(RUNNING_STATE)
		? ` No subagent that this Pi process started still runs: check that a ${RUNNING_STATE} row's child ended before you resume it with ${SUBAGENT_RESUME_TOOL_NAME} or relaunch it.`
		: "";

	return `The swarm board ${boardFile} is not finished: ${countOpenRows(states).join(", ")}.${runningRows} Go on with the open rows, or mark a row ${DROPPED_STATE} with the reason. If you need the user, ask and end your turn.`;
}

function staleAskTimestamps(branch: readonly SessionEntry[]) {
	const timestamps = new Set<number>();

	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== SWARM_ENTRY_TYPE.staleAsk) continue;

		if (Value.Check(STALE_ASK_SCHEMA, entry.data)) timestamps.add(entry.data.timestamp);
	}

	return timestamps;
}

function isStaleAsk(message: ContextMessageLike, stale: ReadonlySet<number>) {
	return (
		message.role === "custom" &&
		message.customType === SWARM_MESSAGE_TYPE.ask &&
		message.timestamp !== undefined &&
		stale.has(message.timestamp)
	);
}

function staleAskNote(timestamp: number) {
	return {
		role: "custom" as const,
		customType: SWARM_MESSAGE_TYPE.staleAskNote,
		content: STALE_ASK_TEXT,
		display: false,
		timestamp,
	};
}

export function registerSwarmAsks(pi: ExtensionAPI, activeSwarm: () => SwarmPaths | undefined) {
	// WARNING: Pi delivers an ask only after the runs queued before it in the same settle, and such a run can settle on the same board first; this holds the ask until the first request that carries it.
	let queuedAsk: string | undefined;
	let warnedStalledBoard: string | undefined;

	pi.on("session_start", () => {
		queuedAsk = undefined;
	});

	// WARNING: a queued ask can reach the lead after a report finished the board, after /swarm stop or after a /tree move to another swarm, also inside a run another message started; it is judged once, at the first request that carries it unanswered, and a stale one gets a note right after it in every request. The verdict is stored: once the lead has answered, a later board state no longer tells what was true then.
	function judgeUnansweredAsks(messages: readonly ContextMessageLike[], stale: Set<number>) {
		const lastAnswer = messages.findLastIndex((message) => message.role === "assistant");

		for (const message of messages.slice(lastAnswer + 1)) {
			const ask = message.role === "custom" ? readAsk(message) : undefined;

			if (!ask) continue;

			if (queuedAsk === askKey(ask)) queuedAsk = undefined;

			if (message.timestamp === undefined || stale.has(message.timestamp)) continue;

			if (activeSwarm()?.boardFile === ask.boardFile && !readBoardProgress(ask.boardFile).finished) continue;
			stale.add(message.timestamp);
			pi.appendEntry(SWARM_ENTRY_TYPE.staleAsk, { version: STALE_ASK_VERSION, timestamp: message.timestamp });
		}
	}

	pi.on("context", (event, ctx) => {
		const stale = staleAskTimestamps(ctx.sessionManager.getBranch());

		judgeUnansweredAsks(event.messages, stale);

		if (!event.messages.some((message) => isStaleAsk(message, stale))) return undefined;

		// WARNING: add, never remove: a removed message can leave a request that ends on the lead's own answer, which providers refuse, and it comes back once the lead answers anything.
		return {
			messages: event.messages.flatMap((message) =>
				isStaleAsk(message, stale) ? [message, staleAskNote(message.timestamp)] : [message],
			),
		};
	});

	return {
		askToGoOn(ctx: ExtensionContext, boardFile: string, states: readonly string[]) {
			const key = askKey({ boardFile, states });

			if (queuedAsk === key) return;

			if (wasAsked(ctx.sessionManager.getBranch(), key)) {
				if (warnedStalledBoard === key) return;
				warnedStalledBoard = key;
				ctx.ui.notify(
					`The swarm board ${boardFile} is not finished, and the lead stopped again on a board state Pi already asked it to go on from. Swarm mode stays on: /swarm <task> gives it more work, /swarm stop ends it.`,
					"warning",
				);

				return;
			}

			queuedAsk = key;
			pi.sendMessage(
				{
					customType: SWARM_MESSAGE_TYPE.ask,
					content: askText(boardFile, states),
					display: true,
					details: { version: ASK_VERSION, boardFile, states: [...states] },
				},
				{ triggerTurn: true },
			);
		},
	};
}
