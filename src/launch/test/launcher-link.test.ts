import { once } from "node:events";
import { connect } from "node:net";
import { assert, createTestDir, describe, it, join, waitUntil } from "../../../test/support/index.ts";
import { readChildPid, RUN_UNTIL_KILLED, startLinkedLauncher } from "../../../test/support/linked-launcher.ts";
import { followLauncher, forgetLauncherLink, type LauncherState, openLauncherLink } from "../launcher-link.ts";

function openFollowedLink() {
	const token = join(createTestDir(), "done.txt");
	const link = openLauncherLink(token);
	assert.ok(link, "the parent opens a launcher link");
	const states: LauncherState[] = [];
	const follow = followLauncher(token, (state) => states.push(state));
	assert.ok(follow);

	return { token, link, states, follow };
}

void describe("launcher link", () => {
	void it("reports the child's exit status over the link before the launcher ends", async () => {
		const { token, link, states } = openFollowedLink();
		const launched = startLinkedLauncher(link, "process.exit(7);");

		await launched.exited;
		await waitUntil(() => states.at(-1)?.kind === "gone", "the link to close", 10_000);

		assert.deepEqual(states, [{ kind: "linked" }, { kind: "gone", exitCode: 7 }]);
		forgetLauncherLink(token);
	});

	void it("reports the shell's status for a child that a signal ended", async () => {
		const { token, link, states } = openFollowedLink();
		const launched = startLinkedLauncher(link, 'process.kill(process.pid, "SIGTERM");');

		await launched.exited;
		await waitUntil(() => states.at(-1)?.kind === "gone", "the link to close", 10_000);

		assert.deepEqual(states.at(-1), { kind: "gone", exitCode: 143 });
		assert.equal(launched.launcher.signalCode, "SIGTERM", "the launcher still re-raises the child's signal");
		forgetLauncherLink(token);
	});

	void it("reports a launcher killed without warning as gone with no exit status", async () => {
		const { token, link, states } = openFollowedLink();
		const launched = startLinkedLauncher(link, RUN_UNTIL_KILLED);
		const childPid = await readChildPid(launched);

		try {
			await waitUntil(() => states.at(-1)?.kind === "linked", "the launcher to link", 10_000);
			launched.launcher.kill("SIGKILL");
			await waitUntil(() => states.at(-1)?.kind === "gone", "the link to close", 10_000);

			assert.deepEqual(states.at(-1), { kind: "gone", exitCode: undefined });
		} finally {
			process.kill(childPid, "SIGKILL");
			forgetLauncherLink(token);
		}
	});

	void it("drops a connection that names no launch the parent expects, and keeps the expected one waiting", async () => {
		const { token, link, follow } = openFollowedLink();
		const stranger = connect(link.socketPath);
		stranger.on("error", () => {});
		stranger.write("not-a-launch\nexit 0\n");

		await once(stranger, "close");

		assert.deepEqual(follow.state(), { kind: "waiting" });
		forgetLauncherLink(token);
	});
});
