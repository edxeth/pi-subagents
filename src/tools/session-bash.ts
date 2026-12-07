import {
	type BashToolOptions,
	createBashToolDefinition,
	type ExtensionAPI,
	type ExtensionToolContext,
	getShellConfig,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { JobShell } from "../runtime/background-jobs.ts";

const DISABLE_ENV = "PI_SUBAGENT_DISABLE_SESSION_BASH";

const BUILTIN_SOURCE_PREFIX = "builtin:";

const BASH_TOOL_NAME = "bash";

export type BackgroundStart = (command: string, shell: JobShell) => string;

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

// WARNING: Pi exports neither its shell environment nor its prefixing, so its own bash definition resolves both: its exec receives what it would run and runs nothing.
async function jobShell(
	options: BashToolOptions,
	call: { toolCallId: string; command: string; signal: AbortSignal | undefined; ctx: ExtensionToolContext },
) {
	const config = getShellConfig(options.shellPath);

	if ((config.commandTransport ?? "argv") !== "argv") {
		throw new Error(
			`the shell ${config.shell} takes its command by ${config.commandTransport}, which a background job does not support`,
		);
	}

	let resolved: JobShell | undefined;

	const resolver = createBashToolDefinition(call.ctx.cwd, {
		...options,
		operations: {
			exec: async (command, _cwd, { env }) => {
				resolved = { shell: config.shell, args: config.args, command, env: env ?? process.env };

				return { exitCode: 0 };
			},
		},
	});

	await resolver.execute(call.toolCallId, { command: call.command }, call.signal, undefined, call.ctx);

	if (resolved === undefined) throw new Error(`Pi's bash resolved no command to run for: ${call.command}`);

	return resolved;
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

		const shellOptions: BashToolOptions = {
			commandPrefix: settings.getShellCommandPrefix(),
			shellPath: settings.getShellPath(),
		};

		const builtin = createBashToolDefinition(ctx.cwd, shellOptions);

		pi.registerTool({
			...builtin,
			async execute(toolCallId, params, signal, onUpdate, toolCtx) {
				const caller = callerOf(toolCallId);
				const pending = pendingStarts.get(caller);

				if (!pending) return builtin.execute(toolCallId, params, signal, onUpdate, toolCtx);
				pendingStarts.delete(caller);
				const shell = await jobShell(shellOptions, { toolCallId, command: params.command, signal, ctx: toolCtx });

				if (!owned()) {
					pending.turnedAway = true;
					throw new Error(TURNED_AWAY);
				}

				const text = pending.start(params.command, shell);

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
