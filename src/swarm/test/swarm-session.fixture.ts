import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { contentText } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { registerSwarmMode } from "../swarm-mode.ts";
import { assert, waitUntil } from "../../../test/support/index.ts";
import { receiverSdkSession } from "../../../test/support/receiver-sdk-session.ts";

export const INSTRUCTIONS = "pi-subagents:swarm-instructions";

export const STOP = "pi-subagents:swarm-stop";

export const RESTART = "pi-subagents:swarm-restart";

const STATE = "pi-subagents:swarm";

export const WAIT_MS = 5000;

export const BOARD_HEADER = [
	"| # | Task | Files | Waits for | Agent | Child | State | Result |",
	"|---|------|-------|-----------|-------|-------|-------|--------|",
];

interface SwarmSessionOptions {
	persisted?: boolean;
	orchestrator?: boolean;
	environment?: Record<string, string>;
	dir?: string;
	skillPaths?: string[];
	before?: ExtensionFactory[];
	afterSwarm?: ExtensionFactory[];
}

interface SwarmControl {
	running: number;
	jobs: number;
	earlier: number;
	earlierAnswer?: () => Promise<number>;
}

export async function swarmSession(t: TestContext, options: SwarmSessionOptions = {}) {
	const notices: string[] = [];
	const control: SwarmControl = { running: 0, jobs: 0, earlier: 0 };

	const receiver = await receiverSdkSession(t, {
		persisted: options.persisted ?? true,
		dir: options.dir,
		skillPaths: options.skillPaths,
		before: options.before,
		notify: (message) => notices.push(message),
		after: [
			(pi) =>
				registerSwarmMode(pi, {
					environment: options.environment ?? {},
					isOrchestratorMode: () => options.orchestrator === true,
					getRunningChildCount: () => control.running,
					getRunningJobCount: () => control.jobs,
					countEarlierChildren: () => control.earlierAnswer?.() ?? Promise.resolve(control.earlier),
				}),
			...(options.afterSwarm ?? []),
		],
	});

	const { session } = receiver;

	async function settle(replies: number) {
		await waitUntil(() => receiver.replies >= replies && session.isIdle, `${replies} replies`, WAIT_MS);
		await session.waitForIdle();
	}

	return { receiver, session, notices, control, settle };
}

export type SwarmSession = Awaited<ReturnType<typeof swarmSession>>;

export function contextMessages(h: SwarmSession) {
	const messages = h.session.sessionManager
		.buildSessionProjection()
		.messages.filter((message) => message.role !== "system");

	return messages.map((message) => {
		if (message.role === "custom")
			return { role: "custom", customType: message.customType, text: contentText(message.content) };

		if (message.role === "user") return { role: "user", text: contentText(message.content) };

		return { role: message.role, text: "" };
	});
}

export function messagesOfType(h: SwarmSession, customType: string) {
	return contextMessages(h).filter((message) => message.customType === customType);
}

export function stateEntries(h: SwarmSession) {
	return h.session.sessionManager
		.getBranch()
		.flatMap((entry) => (entry.type === "custom" && entry.customType === STATE ? [entry.data] : []));
}

export function onState(h: SwarmSession, boardFile: string) {
	return {
		version: 1,
		active: true,
		sessionId: h.session.sessionManager.getSessionId(),
		boardFile,
		resultsFolder: join(boardFile, "..", "results"),
	};
}

export function boardPathOf(h: SwarmSession) {
	const [first] = messagesOfType(h, INSTRUCTIONS);
	const match = first?.text.match(/Keep the plan in (\S+),/);
	assert.ok(match?.[1], "the instructions name the board file");

	return match[1];
}

export function writeBoardRows(boardFile: string, states: readonly string[]) {
	const rows = states.map(
		(state, index) => `| ${index + 1} | piece ${index + 1} | a.ts | - | worker | piece-${index + 1} | ${state} | ok |`,
	);

	writeFileSync(boardFile, ["# Swarm board", "Task: x", "", ...BOARD_HEADER, ...rows, ""].join("\n"));
}

export async function startSwarm(h: SwarmSession, task = "Fix the parser\nand its tests") {
	await h.session.prompt(`/swarm ${task}`);
	await h.settle(1);
}
