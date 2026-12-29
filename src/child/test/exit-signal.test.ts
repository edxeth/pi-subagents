import { join } from "node:path";
import { describe, it } from "node:test";
import { installExitSignal } from "../exit-signal.ts";
import { assert, createTestDir, readFileSync, rmSync, writeFileSync } from "../../../test/support/index.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";

function setup(flushRunUsage: () => void = () => {}) {
	const dir = createTestDir();
	const sessionFile = join(dir, "child.jsonl");
	writeFileSync(sessionFile, "");
	const recorder = new ExtensionRecorder();

	const {
		write: writeExitSignal,
		recordShutdown,
		finish,
	} = installExitSignal(recorder.api, {
		hasDeliveredFinalWarning: () => true,
		flushRunUsage,
	});

	const entries = recorder.appendedEntries;
	const readSidecar = () => JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8"));

	return { dir, sessionFile, entries, writeExitSignal, recordShutdown, finish, readSidecar };
}

void describe("child exit signal", () => {
	void it("reports the tri-state outcome: accepted for done, accepted for ping without a completion marker, owned for refused", () => {
		const { dir, sessionFile, entries, writeExitSignal } = setup();
		const originalSession = process.env.PI_SUBAGENT_SESSION;
		process.env.PI_SUBAGENT_SESSION = sessionFile;

		try {
			const done = writeExitSignal({ type: "done" });
			assert.equal(done, "accepted");
			assert.equal(entries.length, 1);

			const pingSession = join(dir, "ping-child.jsonl");
			writeFileSync(pingSession, "");
			process.env.PI_SUBAGENT_SESSION = pingSession;
			const ping = writeExitSignal({ type: "ping", name: "child", message: "help" }, { supersede: true });
			assert.equal(ping, "accepted");
			assert.equal(entries.length, 1);

			process.env.PI_SUBAGENT_SESSION = sessionFile;
			const refused = writeExitSignal({ type: "ping", name: "child", message: "again" }, { supersede: true });
			assert.equal(refused, "owned");
		} finally {
			if (originalSession == null) delete process.env.PI_SUBAGENT_SESSION;
			else process.env.PI_SUBAGENT_SESSION = originalSession;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("publishes the outcome when the usage report fails to write", () => {
		const { dir, sessionFile, writeExitSignal, readSidecar } = setup(() => {
			throw new Error("ENOSPC: no space left on device");
		});

		const originalSession = process.env.PI_SUBAGENT_SESSION;
		process.env.PI_SUBAGENT_SESSION = sessionFile;

		try {
			assert.equal(writeExitSignal({ type: "ping", name: "child", message: "need help" }), "accepted");
			assert.equal(readSidecar().type, "ping");
		} finally {
			if (originalSession == null) delete process.env.PI_SUBAGENT_SESSION;
			else process.env.PI_SUBAGENT_SESSION = originalSession;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("returns no-session outside a subagent context", () => {
		const { dir, writeExitSignal } = setup();
		const originalSession = process.env.PI_SUBAGENT_SESSION;
		delete process.env.PI_SUBAGENT_SESSION;

		try {
			assert.equal(writeExitSignal({ type: "done" }), "no-session");
		} finally {
			if (originalSession == null) delete process.env.PI_SUBAGENT_SESSION;
			else process.env.PI_SUBAGENT_SESSION = originalSession;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("marks context pressure on a normal completion", () => {
		const { dir, sessionFile, entries, writeExitSignal, readSidecar } = setup();
		const originalSession = process.env.PI_SUBAGENT_SESSION;
		process.env.PI_SUBAGENT_SESSION = sessionFile;

		try {
			writeExitSignal({ type: "done" });

			assert.equal(readSidecar().completionReason, "context-pressure");
			assert.deepEqual(entries.at(-1), {
				customType: "pi-subagent-completion",
				data: { reason: "context-pressure" },
			});
		} finally {
			if (originalSession == null) delete process.env.PI_SUBAGENT_SESSION;
			else process.env.PI_SUBAGENT_SESSION = originalSession;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("marks a report with an open question as a completion too, so that a spent context still blocks a resume", () => {
		const { dir, sessionFile, entries, finish, readSidecar } = setup();
		const originalSession = process.env.PI_SUBAGENT_SESSION;
		process.env.PI_SUBAGENT_SESSION = sessionFile;

		try {
			finish({ shutdown() {} }, "Which table?");

			assert.equal(readSidecar().message, "Which table?");
			assert.deepEqual(entries.at(-1)?.data, { reason: "context-pressure" });
		} finally {
			if (originalSession == null) delete process.env.PI_SUBAGENT_SESSION;
			else process.env.PI_SUBAGENT_SESSION = originalSession;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("records nothing when a ping already owns the outcome", () => {
		const { dir, sessionFile, entries, writeExitSignal, readSidecar } = setup();
		const originalSession = process.env.PI_SUBAGENT_SESSION;
		process.env.PI_SUBAGENT_SESSION = sessionFile;

		try {
			writeExitSignal({ type: "ping", name: "child", message: "need help" });
			writeExitSignal({ type: "done" });

			assert.equal(readSidecar().type, "ping");
			assert.equal(readSidecar().completionReason, undefined);
			assert.deepEqual(entries, [], "a refused exit write must not record an outcome");
		} finally {
			if (originalSession == null) delete process.env.PI_SUBAGENT_SESSION;
			else process.env.PI_SUBAGENT_SESSION = originalSession;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("flags a failure that happened while the context was spent", () => {
		const { dir, sessionFile, entries, writeExitSignal, readSidecar } = setup();
		const originalSession = process.env.PI_SUBAGENT_SESSION;
		process.env.PI_SUBAGENT_SESSION = sessionFile;

		try {
			writeExitSignal({ type: "error", errorMessage: "provider down", stopReason: "error" });

			assert.equal(readSidecar().completionReason, "context-pressure-failure");
			assert.deepEqual(entries, []);
		} finally {
			if (originalSession == null) delete process.env.PI_SUBAGENT_SESSION;
			else process.env.PI_SUBAGENT_SESSION = originalSession;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("does not mark a shutdown the child did not decide", () => {
		const { dir, sessionFile, entries, recordShutdown, readSidecar } = setup();
		const originalSession = process.env.PI_SUBAGENT_SESSION;
		process.env.PI_SUBAGENT_SESSION = sessionFile;

		try {
			recordShutdown(null);

			assert.equal(readSidecar().completionReason, undefined);
			assert.deepEqual(entries.at(-1), {
				customType: "pi-subagent-completion",
				data: { reason: "normal" },
			});
		} finally {
			if (originalSession == null) delete process.env.PI_SUBAGENT_SESSION;
			else process.env.PI_SUBAGENT_SESSION = originalSession;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("still lets a genuine completion supersede an earlier error", () => {
		const { dir, sessionFile, entries, writeExitSignal, readSidecar } = setup();
		const originalSession = process.env.PI_SUBAGENT_SESSION;
		process.env.PI_SUBAGENT_SESSION = sessionFile;

		try {
			writeExitSignal({ type: "error", errorMessage: "provider down", stopReason: "error" });
			writeExitSignal({ type: "done" }, { supersede: true });

			assert.equal(readSidecar().type, "done");
			assert.equal(readSidecar().completionReason, "context-pressure");
			assert.deepEqual(entries.at(-1)?.data, { reason: "context-pressure" });
		} finally {
			if (originalSession == null) delete process.env.PI_SUBAGENT_SESSION;
			else process.env.PI_SUBAGENT_SESSION = originalSession;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
