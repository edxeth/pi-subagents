import { parseArgs } from "@earendil-works/pi-coding-agent";
import { durableTurnEnabled } from "../runtime/durable-turn.ts";

let initialPromptLaunchActive = isInitialPromptInvocation();

function parseInvocation(argv: string[]) {
	return parseArgs(argv.slice(2));
}

function isOneShotPromptArgs(args: ReturnType<typeof parseArgs>) {
	return args.print === true || args.mode === "json" || args.mode === "rpc";
}

function hasInitialPromptArgument(args: ReturnType<typeof parseArgs>) {
	return args.messages.length > 0 || args.fileArgs.length > 0;
}

export function isOneShotPromptInvocation(argv = process.argv) {
	return isOneShotPromptArgs(parseInvocation(argv));
}

function invocationMode(args: ReturnType<typeof parseArgs>) {
	if (args.mode === "rpc" || args.mode === "json") return args.mode;

	return args.print === true ? "print" : "tui";
}

export function hasDurableTurnInvocation(argv = process.argv) {
	return durableTurnEnabled(invocationMode(parseInvocation(argv)));
}

export function isInitialPromptInvocation(argv = process.argv) {
	const args = parseInvocation(argv);

	return !isOneShotPromptArgs(args) && hasInitialPromptArgument(args);
}

export function markInitialPromptLaunchComplete() {
	initialPromptLaunchActive = false;
}

export interface LaunchSession {
	hasUI: boolean;
	mode: string;
}

export function isHeadlessLaunchSession(session: LaunchSession, argv = process.argv) {
	return (!session.hasUI || isOneShotPromptInvocation(argv)) && !durableTurnEnabled(session.mode);
}

export function shouldForceSynchronousLaunch(session: LaunchSession, argv = process.argv) {
	const startupPromptActive = argv === process.argv ? initialPromptLaunchActive : isInitialPromptInvocation(argv);

	return isHeadlessLaunchSession(session, argv) || startupPromptActive;
}
