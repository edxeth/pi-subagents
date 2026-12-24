import { parseArgs } from "@earendil-works/pi-coding-agent";
import { durableTurnEnabled } from "../child-run/durable-turn.ts";

function parseInvocation(argv: string[]) {
	return parseArgs(argv.slice(2));
}

function isOneShotPromptArgs(args: ReturnType<typeof parseArgs>) {
	return args.print === true || args.mode === "json" || args.mode === "rpc";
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

export interface LaunchSession {
	hasUI: boolean;
	mode: string;
}

export function isHeadlessLaunchSession(session: LaunchSession, argv = process.argv) {
	return (!session.hasUI || isOneShotPromptInvocation(argv)) && !durableTurnEnabled(session.mode);
}
