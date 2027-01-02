import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
	countOpenRows,
	DROPPED_STATE,
	readBoardProgress,
	ROW_STATE_WORDS,
	RUNNING_STATE,
	type SwarmPaths,
} from "./swarm-board.ts";
import { SWARM_ENTRY_TYPE, SWARM_MESSAGE_TYPE } from "../session/swarm-entry-types.ts";
import { isSwarmStart } from "./swarm-state.ts";
import { SUBAGENT_RESUME_TOOL_NAME } from "../tools/tool-names.ts";
import { traceSubagentLaunch } from "../trace.ts";

const ASK_VERSION = 1;

const ASK_SCHEMA = Type.Union([
	Type.Object({
		version: Type.Literal(ASK_VERSION),
		boardFile: Type.String(),
		states: Type.Array(Type.String()),
	}),
	Type.Object({
		version: Type.Literal(ASK_VERSION),
		boardFile: Type.String(),
		problems: Type.Array(Type.String()),
	}),
]);

type Ask = { boardFile: string; states: readonly string[] } | { boardFile: string; problems: readonly string[] };

const MAX_REPAIR_ASKS = 10;

const MAX_LISTED_PROBLEMS = 40;

const STALE_ASK_VERSION = 1;

const STALE_ASK_SCHEMA = Type.Object({
	version: Type.Literal(STALE_ASK_VERSION),
	timestamp: Type.Number(),
});

const STALE_ASK_TEXT =
	"The swarm reminder above no longer applies: swarm mode is off, the board is repaired or finished, or another swarm is active now. Do not act on it; reply in one line and end your turn.";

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

function askKey(ask: Ask) {
	return JSON.stringify("states" in ask ? [ask.boardFile, ask.states] : [ask.boardFile, "unreadable", ask.problems]);
}

// WARNING: the stored ask is its own record, so a crash before Pi stores it spends no ask; a board recreated at the same path starts fresh.
function asksOfSwarm(branch: readonly SessionEntry[]) {
	return branch.slice(branch.findLastIndex(isSwarmStart) + 1).flatMap((entry) => {
		const ask = entry.type === "custom_message" ? readAsk(entry) : undefined;

		return ask ? [ask] : [];
	});
}

function stillApplies(ask: Ask) {
	const progress = readBoardProgress(ask.boardFile);

	return "states" in ask ? !progress.finished : !progress.parsed;
}

// WARNING: never call a child lost: one that outlived a crash of the lead can run without any record this process can see.
function askText(boardFile: string, states: readonly string[]) {
	const runningRows = states.includes(RUNNING_STATE)
		? ` No subagent that this Pi process started still runs: check that a ${RUNNING_STATE} row's child ended before you resume it with ${SUBAGENT_RESUME_TOOL_NAME} or relaunch it.`
		: "";

	return `The swarm board ${boardFile} is not finished: ${countOpenRows(states).join(", ")}.${runningRows} Go on with the open rows, or mark a row ${DROPPED_STATE} with the reason. If you need the user, ask and end your turn.`;
}

function repairText(boardFile: string, problems: readonly string[]) {
	const listed = problems.slice(0, MAX_LISTED_PROBLEMS).map((problem) => `- ${problem}`);
	const unlisted = problems.length - listed.length;

	return [
		`Pi cannot read the swarm board ${boardFile}, so it cannot tell which rows are open:`,
		...listed,
		...(unlisted > 0 ? [`- and ${unlisted} more rows`] : []),
		"",
		`Repair the board now, every wrong row included. The State cell holds exactly one of these words: ${ROW_STATE_WORDS}. Put notes in the Result column. Set each state to what is true; do not mark a row finished just to end the swarm. Every row has as many cells as the header; write a pipe inside a cell as \\|. Then go on with the open rows. If you need the user, ask and end your turn.`,
	].join("\n");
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

			if (activeSwarm()?.boardFile === ask.boardFile && stillApplies(ask)) continue;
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

	function send(ask: Ask, content: string) {
		queuedAsk = askKey(ask);
		pi.sendMessage(
			{
				customType: SWARM_MESSAGE_TYPE.ask,
				content,
				display: true,
				details: { version: ASK_VERSION, ...ask },
			},
			{ triggerTurn: true },
		);
	}

	return {
		askToGoOn(ctx: ExtensionContext, boardFile: string, states: readonly string[]) {
			const key = askKey({ boardFile, states });

			if (queuedAsk === key) return;

			// WARNING: every ask since the swarm started counts, so a lead that moves rows back and forth is not asked again.
			if (asksOfSwarm(ctx.sessionManager.getBranch()).some((ask) => askKey(ask) === key)) {
				if (warnedStalledBoard === key) return;
				warnedStalledBoard = key;
				ctx.ui.notify(
					`The swarm board ${boardFile} is not finished, and the lead stopped again on a board state Pi already asked it to go on from. Swarm mode stays on: /swarm <task> gives it more work, /swarm stop ends it.`,
					"warning",
				);

				return;
			}

			send({ boardFile, states }, askText(boardFile, states));
		},

		askToRepair(ctx: ExtensionContext, boardFile: string, problems: readonly string[]) {
			const key = askKey({ boardFile, problems });

			if (queuedAsk === key) return;
			const asks = asksOfSwarm(ctx.sessionManager.getBranch());
			const last = asks.at(-1);
			const unchanged = last !== undefined && askKey(last) === key;
			const repairAsks = asks.filter((ask) => "problems" in ask).length;

			// WARNING: only the last ask counts as unchanged, so a board that breaks the same way again after a repair gets a new ask; the limit ends a lead that keeps writing boards Pi cannot read.
			if (unchanged || repairAsks >= MAX_REPAIR_ASKS) {
				traceSubagentLaunch("swarm.board-not-repaired", {
					boardFile,
					reason: unchanged ? "unchanged" : "limit",
					problems: problems.length,
					repairAsks,
				});

				return;
			}

			send({ boardFile, problems }, repairText(boardFile, problems));
		},
	};
}
