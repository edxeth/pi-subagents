import { parseArgs } from "@earendil-works/pi-coding-agent";
import { durableTurnEnabled } from "../child-run/durable-turn.ts";

function invocationMode(argv: string[]) {
	const args = parseArgs(argv.slice(2));

	if (args.mode === "rpc" || args.mode === "json") return args.mode;

	return args.print === true ? "print" : "tui";
}

export function isOneShotPromptInvocation(argv = process.argv) {
	return invocationMode(argv) !== "tui";
}

export function hasDurableTurnInvocation(argv = process.argv) {
	return durableTurnEnabled(invocationMode(argv));
}

export interface LaunchSession {
	hasUI: boolean;
	mode: string;
}

export function isHeadlessLaunchSession(session: LaunchSession, argv = process.argv) {
	return (!session.hasUI || isOneShotPromptInvocation(argv)) && !durableTurnEnabled(session.mode);
}
