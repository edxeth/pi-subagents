import { parseArgs } from "@earendil-works/pi-coding-agent";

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

export function isInitialPromptInvocation(argv = process.argv): boolean {
	const args = parseInvocation(argv);

	return !isOneShotPromptArgs(args) && hasInitialPromptArgument(args);
}

export function markInitialPromptLaunchComplete(): void {
	initialPromptLaunchActive = false;
}

/**
 * A session with no durable turn for later steer delivery: no UI, or a
 * one-shot `pi -p` / `--mode json|rpc` run. Every launch in it is awaited, so
 * no helper ever reports later.
 */
export function isHeadlessLaunchSession(hasUI: boolean, argv = process.argv): boolean {
	return !hasUI || isOneShotPromptInvocation(argv);
}

export function shouldForceSynchronousLaunch(hasUI: boolean, argv = process.argv): boolean {
	const startupPromptActive = argv === process.argv ? initialPromptLaunchActive : isInitialPromptInvocation(argv);

	return isHeadlessLaunchSession(hasUI, argv) || startupPromptActive;
}
