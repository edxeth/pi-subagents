import type { TestContext } from "node:test";
import { WORKTREE_CAPTURE_BUDGET_MS } from "../../../child-run/shutdown.ts";
import {
	followLauncher,
	forgetLauncherLink,
	type LauncherState,
	openLauncherLink,
} from "../../../process/launcher-link.ts";
import { assert, createTestDir, describe, existsSync, it, join, waitUntil } from "../../../../test/support/index.ts";
import { isLive } from "../../../../test/support/job-waits.ts";
import { readChildPid, startLinkedLauncher } from "../../../../test/support/linked-launcher.ts";

const FREEZE = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);";

async function startChild(t: TestContext, onSignal: string, then: string) {
	const readyFile = join(createTestDir(), "ready");
	const link = openLauncherLink(readyFile);
	assert.ok(link, "the parent opens a launcher link");

	const gone = new Promise<LauncherState>((resolve) => {
		followLauncher(readyFile, (state) => {
			if (state.kind === "gone") resolve(state);
		});
	});

	const launched = startLinkedLauncher(
		link,
		`for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"]) process.on(signal, () => { ${onSignal} }); require("node:fs").writeFileSync(${JSON.stringify(readyFile)}, ""); ${then}`,
	);

	const pid = await readChildPid(launched);

	t.after(() => {
		if (isLive(pid)) process.kill(pid, "SIGKILL");
		forgetLauncherLink(readyFile);
	});
	await waitUntil(() => existsSync(readyFile), "the child to handle its signals", 10_000);

	return { pid, gone, launcher: launched.launcher };
}

void describe("run-child launcher ending its child", { concurrency: true }, () => {
	for (const signal of ["SIGHUP", "SIGTERM"] as const) {
		void it(`kills a child whose blocked event loop never handles ${signal}, and reports its end to the parent`, async (t) => {
			const interrupted = await startChild(t, "", FREEZE);
			const frozen = await startChild(t, "", FREEZE);

			interrupted.launcher.kill("SIGINT");
			frozen.launcher.kill(signal);

			assert.deepEqual(await frozen.gone, { kind: "gone", exitCode: 137 });
			assert.equal(isLive(frozen.pid), false, "the frozen child is gone");
			assert.equal(isLive(interrupted.pid), true, "an interrupt sent before the stop never ends in a kill");
		});
	}

	void it("lets a child that first ends its own subagents and captures their worktrees quit by itself", async (t) => {
		const healthy = await startChild(
			t,
			`setTimeout(() => process.exit(0), ${WORKTREE_CAPTURE_BUDGET_MS})`,
			"setInterval(() => {}, 1000);",
		);

		healthy.launcher.kill("SIGHUP");

		assert.deepEqual(await healthy.gone, { kind: "gone", exitCode: 0 });
	});
});
