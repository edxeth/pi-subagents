import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { ChildProcess } from "node:child_process";
import { installEphemeralSessionExit, removeEphemeralSessionWhenChildEnds } from "../ephemeral-session.ts";
import {
	afterEach,
	assert,
	createSessionFile,
	createTestDir,
	describe,
	it,
	rmSync,
} from "../../../test/support/index.ts";

const dirs: string[] = [];

function sessionIn() {
	const dir = createTestDir();
	dirs.push(dir);
	const sessionFile = createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
	mkdirSync(`${sessionFile}.inbox`);

	return sessionFile;
}

function endedPid() {
	const ended = spawnSync(process.execPath, ["-e", ""]);

	assert.ok(ended.pid, "the stand-in parent did not start");

	return ended.pid;
}

function childExit(env: NodeJS.ProcessEnv) {
	const earlier = process.listeners("exit");
	installEphemeralSessionExit(env);
	const installed = process.listeners("exit").filter((listener) => !earlier.includes(listener));

	for (const listener of installed) process.off("exit", listener);

	return () => {
		for (const listener of installed) listener(0);
	};
}

class ExitedChild extends ChildProcess {
	override exitCode = 0;
}

void describe("a no-session child's temporary session file", () => {
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("is removed by the child itself at its end when its parent's process is gone", () => {
		const sessionFile = sessionIn();

		const exit = childExit({
			PI_SUBAGENT_SESSION: sessionFile,
			PI_SUBAGENT_NO_SESSION: "1",
			PI_SUBAGENT_PARENT_PID: String(endedPid()),
		});

		exit();

		assert.equal(existsSync(sessionFile), false, "the child kept its temporary session file");
		assert.equal(existsSync(`${sessionFile}.inbox`), false, "the child kept its inbox");
	});

	void it("is left to a parent whose process still runs: the parent reads and removes it", () => {
		const sessionFile = sessionIn();

		const exit = childExit({
			PI_SUBAGENT_SESSION: sessionFile,
			PI_SUBAGENT_NO_SESSION: "1",
			PI_SUBAGENT_PARENT_PID: String(process.pid),
		});

		exit();

		assert.equal(existsSync(sessionFile), true, "the child removed a file its living parent still owns");
	});

	void it("is never removed by a child launched without no-session, even with its parent gone", () => {
		const sessionFile = sessionIn();

		const exit = childExit({
			PI_SUBAGENT_SESSION: sessionFile,
			PI_SUBAGENT_NO_SESSION: "",
			PI_SUBAGENT_PARENT_PID: String(endedPid()),
		});

		exit();

		assert.equal(existsSync(sessionFile), true, "the child removed a saved session file");
	});

	void it("is removed at once by a parent that stops watching a child that already ended", () => {
		const sessionFile = sessionIn();
		removeEphemeralSessionWhenChildEnds(sessionFile, new ExitedChild());

		assert.equal(existsSync(sessionFile), false, "the ended child's session file was kept");
	});
});
