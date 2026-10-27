import { parseArgs } from "@earendil-works/pi-coding-agent";
import { durableTurnEnabled } from "../runtime/durable-turn.ts";

/** True from process start until the startup prompt's launches finish; cleared by `markInitialPromptLaunchComplete`. */
let initialPromptLaunchActive = isInitialPromptInvocation();

function parseInvocation(argv: string[]): ReturnType<typeof parseArgs> {
	// Pi parses before extensions register their flag types, so unknown long flags
	// stay in `unknownFlags` until the resource loader validates them.
	return parseArgs(argv.slice(2));
}

function isOneShotPromptArgs(args: ReturnType<typeof parseArgs>): boolean {
	return args.print === true || args.mode === "json" || args.mode === "rpc";
}

function hasInitialPromptArgument(args: ReturnType<typeof parseArgs>): boolean {
	return args.messages.length > 0 || args.fileArgs.length > 0;
}

export function isOneShotPromptInvocation(argv = process.argv): boolean {
	return isOneShotPromptArgs(parseInvocation(argv));
}

/** The Pi mode this invocation runs in, as `ExtensionContext.mode` names it. */
function invocationMode(args: ReturnType<typeof parseArgs>): string {
	if (args.mode === "rpc" || args.mode === "json") return args.mode;

	return args.print === true ? "print" : "tui";
}

/**
 * A `pi -p` or `--mode json` run whose turn stays open for its children
 * (`src/runtime/durable-turn.ts`), for the parts that are fixed before any
 * session exists (the `subagent` tool description).
 */
export function hasDurableTurnInvocation(argv = process.argv): boolean {
	return durableTurnEnabled(invocationMode(parseInvocation(argv)));
}

export function isInitialPromptInvocation(argv = process.argv): boolean {
	const args = parseInvocation(argv);

	return !isOneShotPromptArgs(args) && hasInitialPromptArgument(args);
}

export function markInitialPromptLaunchComplete(): void {
	initialPromptLaunchActive = false;
}

/** What decides a session's launches: its UI and its Pi mode (`ExtensionContext`). */
export interface LaunchSession {
	hasUI: boolean;
	mode: string;
}

/**
 * A session that cannot take a later report: no UI, or a one-shot `pi -p` /
 * `--mode json|rpc` run, unless its turn stays open for its children (print
 * and JSON mode with the durable turn, `src/runtime/durable-turn.ts`). Every
 * launch in it is awaited, so no helper ever reports later.
 */
export function isHeadlessLaunchSession(session: LaunchSession, argv = process.argv): boolean {
	return (!session.hasUI || isOneShotPromptInvocation(argv)) && !durableTurnEnabled(session.mode);
}

export function shouldForceSynchronousLaunch(session: LaunchSession, argv = process.argv): boolean {
	const startupPromptActive = argv === process.argv ? initialPromptLaunchActive : isInitialPromptInvocation(argv);

	return isHeadlessLaunchSession(session, argv) || startupPromptActive;
}
