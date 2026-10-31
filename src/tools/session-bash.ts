import { createBashToolDefinition, type ExtensionAPI, SettingsManager } from "@earendil-works/pi-coding-agent";

/**
 * Pi's built-in bash, re-registered so that a background job starts as a bash tool call (ADR 0008).
 *
 * background_command starts a job through `ctx.executeTool("bash")`, so the session's own rules
 * apply to it: a tool_call handler (a permission gate) sees and can block a bash call, a turned-off bash is not
 * callable, and a bash another extension replaced (a sandbox, a remote shell) runs the command itself. Pi's
 * built-in bash cannot hand a command over to a job, so this module registers Pi's own definition in its place:
 * every call runs the built-in's code unchanged, except the one bash call nested in a background start that
 * expects it (Pi names a nested call `<calling id>/<n>`). That call starts the job with pi-subagents'
 * process control (process group, crash record, log cap) instead of running the command.
 *
 * Only an active, built-in bash is re-registered: registering a tool turns it on, so a turned-off bash must stay
 * unregistered, and a replaced bash belongs to the extension that replaced it. Pi keeps the first registration of a
 * tool name in extension load order, so this module takes Pi's bash over when a run starts, not at session start: a
 * bash that an extension loaded after this one registers in its own session_start handler is in place by then. A
 * bash that an extension loaded before this one registers later still takes effect over this one, so ownership is
 * checked against the bash in effect, never cached.
 *
 * Pi picks the bash for a nested call before the session's tool_call handlers run, and a bash that took effect over
 * this one stays in effect. So when this module's tool_call handler sees a background start's call while another
 * extension's bash is in effect, that bash may have been picked: the handler turns the call away unrun, and the start
 * runs the command again through that bash, as an adopted job whose admission comes before its call. A handler after
 * this one may still wait while another bash takes effect, so this module's bash checks once more before it starts
 * the job, and turns the call away the same way. The session's tool_call handlers then see the command twice.
 */

/**
 * Set to "1" by an SDK host whose base bash is its own (Pi shows such a bash as built-in): this module then leaves
 * the session's bash alone, and background starts run through it as adopted jobs. Children never inherit it
 * (`LAUNCHER_ONLY_ENV_KEYS` in `src/launch/child-env.ts`): they run Pi's own bash.
 */
const DISABLE_ENV = "PI_SUBAGENT_DISABLE_SESSION_BASH";

/** Pi marks the tools it ships with source paths under this prefix. */
const BUILTIN_SOURCE_PREFIX = "builtin:";

const BASH_TOOL_NAME = "bash";

/** Starts the job for a background start's bash call; returns the text the nested call returns. */
export type BackgroundStart = (command: string) => string;

/** A background start's expectation of its bash call. */
export interface BackgroundStartExpectation {
	/** The call was turned away unrun: another extension's bash was in effect when it reached the tool_call handlers. */
	readonly turnedAway: boolean;
	release(): void;
}

export interface SessionBash {
	/** This session's bash is Pi's built-in one, re-registered here: background starts get pi-subagents' process control. */
	owned(): boolean;
	/** The next bash call nested in the tool call `callerId` starts a job instead of running, or is turned away. */
	expectBackgroundStart(callerId: string, start: BackgroundStart): BackgroundStartExpectation;
}

/** The block reason of a turned-away call: the start runs its command again, through the bash in effect. */
const TURNED_AWAY =
	"Turned away by pi-subagents: the background start runs this command through the session's bash, which another extension replaced.";

/** The id of the tool call a nested call belongs to: Pi names nested calls `<calling id>/<n>`. */
function callerOf(toolCallId: string): string {
	const slash = toolCallId.lastIndexOf("/");

	return slash === -1 ? "" : toolCallId.slice(0, slash);
}

export function registerSessionBash(pi: ExtensionAPI): SessionBash {
	// Read once, when the extension loads: the opt-out holds for the whole process.
	const optedOut = process.env[DISABLE_ENV] === "1";
	/** The source of this module's bash once it took Pi's over: ownership holds while the bash in effect has it. */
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
		// Pi builds its bash from these two settings, read through its settings manager, which normalizes the shell path.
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
	};
}
