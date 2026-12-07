const LIMIT = "<limit>";

const BOARD_FILE = "<board file>";

const RESULTS_FOLDER = "<results folder>";

const SWARM_INSTRUCTIONS_TEMPLATE = `The user asked for this task as a swarm: you lead, and subagents do the pieces in parallel. At most ${LIMIT} subagents run at once.

1. Look first, yourself or with read-only agents, until you can list the real pieces of work.
2. One task is one piece with its own files and its own quick check. Give each such piece to one agent, never more; do a piece yourself only when it is a change of a few lines. Work that is sequential or shares files stays with one agent: if the work does not split, say so and use one agent or a few. Before the first launch, say how many agents you will use and why.
3. Keep the plan in ${BOARD_FILE}, which already holds an empty table: add one row per task under it and keep its columns. Change one row at a time with an edit; never write the whole file again. If you lose track, read it again.
4. The plan may change. When a result changes the picture, add, split, drop or reorder rows and launch more agents; note why in one line on the board. Work that a report reveals gets a row of its own: launch it when the goal needs it, else drop it with the reason. Never skip it quietly.
5. Pick each agent from \`<subagents>\` by what the task needs. Prefer later_message and exits_automatically agents. Avoid wait_here agents (you wait for their whole batch) and human_or_agent_must_finish agents (they hold a slot until someone closes them).
6. One file has one writer at a time. This covers you, agents that edit this checkout, and own_worktree agents alike. Prefer own_worktree agents for code changes.
7. Each brief is short and names the task, the files it owns by paths relative to the repository root, the finished tasks it builds on, and the focused check that proves it done: the tests for its files, never the full suite. Put what the briefs share in the shared task of one \`children\` call: the top level holds only that task and the agent, each item its own name, title and task. End each brief with: "If you can write files, write your full result to ${RESULTS_FOLDER}/<your name>.md. Reply in at most five lines: the outcome and the path. If your work changes another task, tell the lead."
8. A task is ready when every task it waits for is done and brought in. Launch every ready task in one message, up to the free slots; an llm-as-a-verifier agent takes several. A batch larger than the free slots starts nothing. Update the board in the same message.
9. While agents run, you may do work that touches no file a task owns, and launch more as tasks become ready.
10. On each report: bring an own_worktree result in now with its command and update the row. Then, in your next message, launch the tasks it unblocks: calls in one message run at the same time, so a launch beside the command would start without the change. Relaunch a failed task once with a changed brief; if it fails again, mark it dropped with the reason.
11. The swarm is done when every row is done or dropped with a reason. Then run the full check once and report what passed, what failed and what was dropped.`;

export const SWARM_STOP_INSTRUCTION =
	"The user stopped the swarm. Start no new tasks for it. Subagents that are still running keep running: handle their reports as they arrive, and bring in finished own_worktree results. Mark the rows you will not start as dropped. Then report what is done, what is still running and what stays open.";

const SWARM_STILL_ACTIVE_LINE = "The swarm is still active. Read the board again before you act.";

export interface SwarmPaths {
	boardFile: string;
	resultsFolder: string;
}

export function swarmInstructions(limit: number, paths: SwarmPaths) {
	// WARNING: replace through functions: a replacement string reads `$&` and the like in a path as patterns.
	return SWARM_INSTRUCTIONS_TEMPLATE.replaceAll(LIMIT, () => String(limit))
		.replaceAll(BOARD_FILE, () => paths.boardFile)
		.replaceAll(RESULTS_FOLDER, () => paths.resultsFolder);
}

export function swarmReminder(limit: number, paths: SwarmPaths) {
	return `${swarmInstructions(limit, paths)}\n\n${SWARM_STILL_ACTIVE_LINE}`;
}

export function swarmRestart(limit: number, paths: SwarmPaths) {
	return `Swarm mode is on again. The swarm rules above still apply, with these changes: the board is ${paths.boardFile}, results go to ${paths.resultsFolder}, and at most ${limit} subagents run at once.`;
}

export function swarmAddition(boardFile: string, task: string) {
	return `Add this to the swarm; the rules and the board (${boardFile}) are unchanged.\n${task}`;
}
