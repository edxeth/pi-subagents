import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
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

function openLinksIn(temporaryFolder: string) {
	const script = `
		const { openLauncherLink } = await import(${JSON.stringify(new URL("../launcher-link.ts", import.meta.url).href)});
		const before = process.listenerCount("exit");
		const sockets = [];
		for (let i = 0; i < 4; i++) sockets.push(openLauncherLink("sample")?.socketPath ?? "none");
		console.log(JSON.stringify({ sockets, addedExitListeners: process.listenerCount("exit") - before }));
	`;

	const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
		encoding: "utf8",
		env: { ...process.env, TMPDIR: temporaryFolder },
	});

	const opened: { sockets: string[]; addedExitListeners: number } = JSON.parse(output);

	return opened;
}

void describe("launcher link", () => {
	void it("falls back to /tmp, with one folder and one exit listener for all links, when the temp folder makes the socket path too long", () => {
		const longRoot = join(createTestDir(), "x".repeat(120));
		mkdirSync(longRoot);

		const { sockets, addedExitListeners } = openLinksIn(longRoot);

		assert.ok(sockets[0].startsWith("/tmp/pi-subagent-link-"), sockets[0]);
		assert.equal(new Set(sockets).size, 1);
		assert.equal(addedExitListeners, 1);
		assert.deepEqual(readdirSync(longRoot), [], "no link folder was made there");
	});

	void it("places the socket under the temp folder when that keeps its path short enough", (t) => {
		const shortRoot = mkdtempSync("/tmp/pi-ll-");
		t.after(() => rmSync(shortRoot, { recursive: true, force: true }));

		const { sockets } = openLinksIn(shortRoot);

		assert.ok(sockets[0].startsWith(join(shortRoot, "pi-subagent-link-")), sockets[0]);
	});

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
