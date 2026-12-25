import { once } from "node:events";
import type { BackgroundChildProcess } from "../../src/types.ts";

export async function untilChildExits(child: BackgroundChildProcess | undefined) {
	if (!child) throw new Error("The launch started no background child process");
	// WARNING: the runtime unrefs a background child, and an unref'd child does not keep the test's event loop alive.
	child.ref();

	if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
}
