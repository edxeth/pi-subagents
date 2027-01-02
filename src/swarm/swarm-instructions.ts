import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSpawnWidthConfigError, getSpawnWidthLimit } from "../child-run/spawn-width.ts";
import { DROPPED_STATE, ROW_STATE_WORDS, RUNNING_STATE, type SwarmPaths } from "./swarm-board.ts";
import { type RosterLabel, SUBAGENTS_SECTION } from "../agents/roster-section.ts";
import { SWARM_MESSAGE_TYPE } from "../session/swarm-entry-types.ts";
import { SUBAGENT_RESUME_TOOL_NAME } from "../tools/tool-names.ts";

const LIMIT = "<limit>";

const BOARD_FILE = "<board file>";

const RESULTS_FOLDER = "<results folder>";

const ROSTER_LABEL = {
	reportsLater: "later_message",
	callWaits: "wait_here",
	endsItself: "exits_automatically",
	staysOpen: "human_or_agent_must_finish",
	worktree: "own_worktree",
} as const satisfies Record<string, RosterLabel>;

const SWARM_INSTRUCTIONS_TEMPLATE = `The user asked for this task as a swarm: you lead, and subagents do the pieces in parallel. At most ${LIMIT} subagents run at once.

Resolve references like "go" from the conversation. If the intended work is unclear, ask before adding rows, launching agents or making changes. Follow any skill or workflow the user invokes. Its steps, constraints and completion criteria take precedence over the coordination rules below.

1. Look first, yourself or with read-only agents, until you can list the real pieces of work.
2. Give each task one owner, a clear outcome and a way to check it. Keep closely related steps together. If the work does not split, say so and use one agent. Before the first launch, say how many agents you will use and why.
3. Keep the plan in ${BOARD_FILE}, which already holds an empty table: add one row per task under it and keep its columns. Change one row at a time with an edit; never write the whole file again. The State cell holds exactly one of these words and nothing else: ${ROW_STATE_WORDS}. Put details such as commits, check results and reasons in Result. Record references and decisions needed to resume, not a second copy of the request. If you lose track, read it again.
4. Add work from a report only if the user's goal requires it. Group related fixes with the original task and reuse its owner when practical. Mention useful extras in the final report instead of adding tasks. Note plan changes on the board. Add further user requests to this same board.
5. Pick each agent from \`<${SUBAGENTS_SECTION}>\` by what the task needs. Prefer ${ROSTER_LABEL.reportsLater} and ${ROSTER_LABEL.endsItself} agents. Avoid ${ROSTER_LABEL.callWaits} agents (you wait for their whole batch) and ${ROSTER_LABEL.staysOpen} agents (they hold a slot until someone closes them).
6. One file has one writer at a time. This covers you, agents that edit this checkout, and ${ROSTER_LABEL.worktree} agents alike. Prefer ${ROSTER_LABEL.worktree} agents for code changes.
7. Keep briefs short. Name the outcome, any inputs and files the agent owns, and a focused check for its part, not the whole result. Put shared instructions in the top-level task of one \`children\` call and only the differences in each child. End each brief with: "If you can write files, write your full result to ${RESULTS_FOLDER}/<your name>.md. Reply in at most five lines: the outcome and the path. If your work changes another task, tell the lead."
8. A task is ready once its prerequisites are complete and available. Launch independent ready tasks together unless they would compete for a shared resource. The slot limit is a ceiling, not a target. Count all slots each agent needs: an oversized batch starts nothing. Update the board in the same message.
9. While agents run, you may do work that touches no file a task owns, and launch more as tasks become ready.
10. On each report: bring an ${ROSTER_LABEL.worktree} result in now with its command and update the row. Then, in your next message, launch the tasks it unblocks: calls in one message run at the same time, so a launch beside the command would start without the change. Relaunch a failed task once with a changed brief; if it fails again, mark it ${DROPPED_STATE} with the reason in Result.
11. Keep required review and repairs on the board. Before closing the final row, check the combined result against the user's goal. Run any required full check once. Report what passed, what failed, what was dropped and any unmet requirements.`;

const SWARM_STILL_ACTIVE_LINE = `The swarm is still active. Read the board again before you act. A row marked ${RUNNING_STATE} whose child no longer runs needs ${SUBAGENT_RESUME_TOOL_NAME} or a relaunch.`;

function swarmInstructions(limit: number, paths: SwarmPaths) {
	// WARNING: replace through functions: a replacement string reads `$&` and the like in a path as patterns.
	return SWARM_INSTRUCTIONS_TEMPLATE.replaceAll(LIMIT, () => String(limit))
		.replaceAll(BOARD_FILE, () => paths.boardFile)
		.replaceAll(RESULTS_FOLDER, () => paths.resultsFolder);
}

function swarmRestart(limit: number, paths: SwarmPaths) {
	return `Swarm mode is on again. The swarm rules above still apply, with these changes: the board is ${paths.boardFile}, results go to ${paths.resultsFolder}, and at most ${limit} subagents run at once.`;
}

function holdsInstructions(messages: readonly { role: string; customType?: string }[]) {
	return messages.some(
		(message) => message.role === "custom" && message.customType === SWARM_MESSAGE_TYPE.instructions,
	);
}

function conversationHoldsInstructions(ctx: Pick<ExtensionContext, "sessionManager">) {
	return holdsInstructions(ctx.sessionManager.buildSessionProjection().messages);
}

export function registerSwarmInstructions(pi: ExtensionAPI, activeSwarm: () => SwarmPaths | undefined) {
	// WARNING: Pi stores a message sent during a run only when the turn ends, so until the run settles the conversation can lack instructions that are already on their way.
	let sentInRun = false;

	function reminder() {
		const active = activeSwarm();

		if (!active || getSpawnWidthConfigError() !== undefined) return undefined;

		return {
			customType: SWARM_MESSAGE_TYPE.instructions,
			content: `${swarmInstructions(getSpawnWidthLimit(), active)}\n\n${SWARM_STILL_ACTIVE_LINE}`,
			display: false,
			details: { ...active, reminder: true },
		};
	}

	// WARNING: triggerTurn false, never a steer: Pi steers one message per turn, so a busy lead would read the instructions in a turn without the task, and a restored copy would start a run. An idle session stores the message at once; a streaming one stores it when the turn ends, just before a steered task.
	function send(message: Parameters<ExtensionAPI["sendMessage"]>[0]) {
		pi.sendMessage(message, { triggerTurn: false });
		sentInRun = true;
	}

	pi.on("agent_settled", () => {
		sentInRun = false;
	});

	// WARNING: Pi can compact between two requests of one run, and the stored reminder lands only after the next one; a request that lacks the instructions carries the reminder unstored.
	pi.on("context", (event) => {
		const missing = holdsInstructions(event.messages) ? undefined : reminder();

		if (!missing) return undefined;

		return { messages: [...event.messages, { role: "custom" as const, ...missing, timestamp: Date.now() }] };
	});

	return {
		sendAtStart(ctx: Pick<ExtensionContext, "sessionManager">, paths: SwarmPaths) {
			const limit = getSpawnWidthLimit();
			const restart = sentInRun || conversationHoldsInstructions(ctx);

			send({
				customType: restart ? SWARM_MESSAGE_TYPE.restart : SWARM_MESSAGE_TYPE.instructions,
				content: restart ? swarmRestart(limit, paths) : swarmInstructions(limit, paths),
				display: false,
				details: { ...paths, limit },
			});
		},

		restore(ctx: Pick<ExtensionContext, "sessionManager">) {
			sentInRun = false;
			const due = reminder();

			if (due && !conversationHoldsInstructions(ctx)) send(due);
		},
	};
}
