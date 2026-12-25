import { spawn } from "node:child_process";
import type { RunningSubagent } from "../../types.ts";
import { type HostedBackgroundStart, startHostedBackgroundChild } from "./background-host.ts";
import { getSubagentChildProcessEnv } from "./child-command.ts";
import { endChildInput } from "../../process/child-input.ts";

type BackgroundChildStart = Omit<HostedBackgroundStart, "onOutput">;

const OUTPUT_TAIL_CHARS = 4000;

function appendTail(current: string | undefined, chunk: Buffer) {
	return `${current ?? ""}${chunk.toString()}`.slice(-OUTPUT_TAIL_CHARS);
}

function spawnChild(start: BackgroundChildStart) {
	const { invocation, parentClosePolicy } = start;
	const input = start.stdinText === undefined ? "ignore" : "pipe";
	const output = parentClosePolicy === "continue" ? "ignore" : "pipe";

	return spawn(invocation.command, invocation.args, {
		cwd: start.cwd,
		detached: true,
		stdio: [input, output, output],
		env: getSubagentChildProcessEnv(start.envOverrides, start.denyPatterns),
	});
}

export function startBackgroundChild(running: RunningSubagent, start: BackgroundChildStart) {
	const outcome = startHostedBackgroundChild({
		...start,
		onOutput: (tail) => {
			running.stdoutTail = tail;
			running.stderrTail = tail;
		},
	});

	running.hostedTerminal = outcome?.kind === "hosted" ? outcome.terminal : undefined;
	running.backgroundHostFallback = outcome?.kind === "fallback" ? outcome.reason : undefined;

	const child = outcome?.kind === "hosted" ? outcome.child : spawnChild(start);
	running.childProcess = child;
	endChildInput(child.stdin, start.stdinText);
	child.unref();
	child.stdout?.on("data", (chunk: Buffer) => {
		running.stdoutTail = appendTail(running.stdoutTail, chunk);
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		running.stderrTail = appendTail(running.stderrTail, chunk);
	});

	return child;
}
