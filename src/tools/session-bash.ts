import { createBashToolDefinition, type ExtensionAPI, SettingsManager } from "@earendil-works/pi-coding-agent";

const DISABLE_ENV = "PI_SUBAGENT_DISABLE_SESSION_BASH";

const BUILTIN_SOURCE_PREFIX = "builtin:";

const BASH_TOOL_NAME = "bash";

export type BackgroundStart = (command: string) => string;

export interface BackgroundStartExpectation {
	readonly turnedAway: boolean;
	release(): void;
}

export interface SessionBash {
	owned(): boolean;
	expectBackgroundStart(callerId: string, start: BackgroundStart): BackgroundStartExpectation;
}

const TURNED_AWAY =
	"Turned away by pi-subagents: the background start runs this command through the session's bash, which another extension replaced.";

function callerOf(toolCallId: string) {
	const slash = toolCallId.lastIndexOf("/");

	return slash === -1 ? "" : toolCallId.slice(0, slash);
}

export function registerSessionBash(pi: ExtensionAPI) {
	const optedOut = process.env[DISABLE_ENV] === "1";
	let ownSource: string | undefined;
	const pendingStarts = new Map<string, { start: BackgroundStart; turnedAway: boolean }>();
	const bashInEffect = () => pi.getAllTools().find((tool) => tool.name === BASH_TOOL_NAME);
	const owned = () => ownSource !== undefined && bashInEffect()?.sourceInfo.path === ownSource;

	pi.on("tool_call", (event) => {
		if (event.toolName !== BASH_TOOL_NAME) return undefined;
		const pending = pendingStarts.get(callerOf(event.toolCallId));

		if (!pending || owned()) return undefined;
		pending.turnedAway = true;

		return { block: true, reason: TURNED_AWAY };
	});

	pi.on("before_agent_start", (_event, ctx) => {
		if (optedOut || ownSource !== undefined || !pi.getActiveTools().includes(BASH_TOOL_NAME)) return;

		if (!bashInEffect()?.sourceInfo.path.startsWith(BUILTIN_SOURCE_PREFIX)) return;
		const settings = SettingsManager.inMemory(pi.getSettings());

		const builtin = createBashToolDefinition(ctx.cwd, {
			commandPrefix: settings.getShellCommandPrefix(),
			shellPath: settings.getShellPath(),
		});

		pi.registerTool({
			...builtin,
			async execute(toolCallId, params, signal, onUpdate, toolCtx) {
				const caller = callerOf(toolCallId);
				const pending = pendingStarts.get(caller);

				if (!pending) return builtin.execute(toolCallId, params, signal, onUpdate, toolCtx);
				pendingStarts.delete(caller);

				if (!owned()) {
					pending.turnedAway = true;
					throw new Error(TURNED_AWAY);
				}

				const text = pending.start(params.command);

				return {
					content: [{ type: "text", text }],
					details: undefined,
					structuredContent: { output: text, truncated: false, exit_code: 0, wall_time_seconds: 0 },
				};
			},
		});
		ownSource = bashInEffect()?.sourceInfo.path;
	});

	return {
		owned,
		expectBackgroundStart(callerId, start) {
			const pending = { start, turnedAway: false };

			pendingStarts.set(callerId, pending);

			return {
				get turnedAway() {
					return pending.turnedAway;
				},
				release: () => {
					if (pendingStarts.get(callerId) === pending) pendingStarts.delete(callerId);
				},
			};
		},
	} satisfies SessionBash;
}
