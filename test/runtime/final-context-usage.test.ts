import { join } from "node:path";
import { rmSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	formatContextExitNotice,
	formatFinalContextUsage,
	formatSessionRef,
	resolveFinalContextUsage,
} from "../../src/runtime/final-context-usage.ts";
import { SUBAGENT_COMPLETION_ENTRY } from "../../src/tools/context-reminders.ts";
import type { RunningSubagent, SessionUsage } from "../../src/types.ts";
import { assert, createTestDir } from "../support/index.ts";

function writeChildSession(dir: string, entries: object[]): string {
	const file = join(dir, "child.jsonl");
	writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

	return file;
}

function makeRunning(sessionFile: string): RunningSubagent {
	return {
		id: "child-final-usage",
		name: "Child",
		task: "Do the work",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile,
		launchEntryCount: 0,
		modelContextWindow: 200_000,
	};
}

void describe("final context usage", () => {
	void it("reports that the child was warned before it finished", () => {
		const dir = createTestDir();

		try {
			const sessionFile = writeChildSession(dir, [
				{
					type: "custom",
					customType: SUBAGENT_COMPLETION_ENTRY,
					data: { reason: "context-pressure" },
				},
			]);

			const usage = resolveFinalContextUsage(makeRunning(sessionFile), {
				reason: "done",
				exitCode: 0,
				contextTokens: 182_000,
				contextWindow: 200_000,
			});

			assert.equal(usage.contextWarned, true);
			assert.equal(usage.contextTokens, 182_000);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("lets a later clean completion release an earlier context-pressure exit", () => {
		const dir = createTestDir();

		try {
			const sessionFile = writeChildSession(dir, [
				{
					type: "custom",
					customType: SUBAGENT_COMPLETION_ENTRY,
					data: { reason: "context-pressure" },
				},
				{
					type: "custom",
					customType: SUBAGENT_COMPLETION_ENTRY,
					data: { reason: "normal" },
				},
			]);

			const usage = resolveFinalContextUsage(makeRunning(sessionFile), {
				reason: "done",
				exitCode: 0,
				contextTokens: 60_000,
				contextWindow: 200_000,
			});

			assert.equal(usage.contextWarned, undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("does not mark a child that only saw an early warning and finished", () => {
		const dir = createTestDir();

		try {
			// Reminder entries alone are not evidence of a context-driven exit.
			const sessionFile = writeChildSession(dir, [
				{
					type: "custom",
					customType: "pi-subagent-context-reminders",
					data: { sentThresholds: [80, 85, 90] },
				},
			]);

			const usage = resolveFinalContextUsage(makeRunning(sessionFile), {
				reason: "done",
				exitCode: 0,
				contextTokens: 182_000,
				contextWindow: 200_000,
			});

			assert.equal(usage.contextWarned, undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("reports no warning for a child that never crossed a threshold", () => {
		const dir = createTestDir();

		try {
			const sessionFile = writeChildSession(dir, [{ type: "message", message: { role: "user" } }]);

			const usage = resolveFinalContextUsage(makeRunning(sessionFile), {
				reason: "done",
				exitCode: 0,
				contextTokens: 40_000,
				contextWindow: 200_000,
			});

			assert.equal(usage.contextWarned, undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("trusts the exit sidecar when the child persisted nothing", () => {
		const dir = createTestDir();

		try {
			// Real no-session children run with --no-session, so nothing is ever
			// persisted; the exit sidecar is the only channel that survives.
			const sessionFile = writeChildSession(dir, [{ type: "message", message: { role: "user" } }]);

			const usage = resolveFinalContextUsage(
				{ ...makeRunning(sessionFile), noSession: true },
				{
					reason: "done",
					exitCode: 0,
					contextTokens: 3_000,
					contextWindow: 200_000,
					completionReason: "context-pressure",
				},
			);

			assert.equal(usage.contextWarned, true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("survives a truncated session file without claiming a warning", () => {
		const dir = createTestDir();

		try {
			const sessionFile = join(dir, "truncated.jsonl");
			writeFileSync(sessionFile, `{"type":"custom","customType":"pi-subagent-context-remin`);

			// No usable sidecar, so the unreadable transcript itself is exercised.
			const usage = resolveFinalContextUsage(makeRunning(sessionFile), {
				reason: "done",
				exitCode: 0,
			});

			assert.equal(usage.contextWarned, undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("reports no warning when the session file is already gone", () => {
		const dir = createTestDir();

		try {
			const usage = resolveFinalContextUsage(makeRunning(join(dir, "missing.jsonl")), {
				reason: "done",
				exitCode: 0,
				contextTokens: 40_000,
				contextWindow: 200_000,
			});

			assert.equal(usage.contextWarned, undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

function makeRunningWithRef(sessionFile: string): RunningSubagent {
	return { ...makeRunning(sessionFile), model: "anthropic/claude-x", modelRef: "anthropic/claude-x" };
}

const assistantEntry = (usage: SessionUsage, identity: { provider?: string; model?: string } = {}) => ({
	type: "message",
	message: {
		role: "assistant",
		...identity,
		usage,
		content: [{ type: "text", text: "snapshot" }],
	},
});

void describe("final context usage sources", () => {
	void it("prefers a finite exit sidecar over the transcript", () => {
		const dir = createTestDir();

		try {
			// The transcript snapshot (999) must lose to the sidecar (42).
			const sessionFile = writeChildSession(dir, [
				assistantEntry({ totalTokens: 999 }, { provider: "anthropic", model: "claude-x" }),
			]);

			const usage = resolveFinalContextUsage(makeRunningWithRef(sessionFile), {
				reason: "done",
				exitCode: 0,
				contextTokens: 42,
				contextWindow: 200_000,
			});

			assert.equal(usage.contextTokens, 42);
			assert.equal(usage.contextWindow, 200_000);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("matches a transcript snapshot by the exact launch model, colon tags included", () => {
		const dir = createTestDir();

		try {
			const tagged = writeChildSession(dir, [
				assistantEntry({ totalTokens: 7_000 }, { provider: "synthetic", model: "engine:high" }),
			]);

			const launches = [
				{ model: "synthetic/engine:high", modelRef: "synthetic/engine:high", counted: true },
				{ model: "synthetic/engine:high", modelRef: "synthetic/engine:high:low", counted: true },
				// The untagged model at level `high` has the same joined ref but is a different model.
				{ model: "synthetic/engine", modelRef: "synthetic/engine:high", counted: false },
			];

			for (const { model, modelRef, counted } of launches) {
				const usage = resolveFinalContextUsage(
					{ ...makeRunning(tagged), model, modelRef },
					{ reason: "done", exitCode: 0 },
				);

				assert.equal(usage.contextTokens, counted ? 7_000 : undefined, `${model} as ${modelRef}`);
				assert.equal(usage.contextWindow, counted ? 200_000 : undefined, `${model} as ${modelRef}`);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("rejects a non-finite sidecar and falls back to the transcript", () => {
		const dir = createTestDir();

		try {
			const sessionFile = writeChildSession(dir, [
				assistantEntry({ totalTokens: 7_000 }, { provider: "anthropic", model: "claude-x" }),
			]);

			const usage = resolveFinalContextUsage(makeRunningWithRef(sessionFile), {
				reason: "done",
				exitCode: 0,
				contextTokens: Number.NaN,
				contextWindow: 200_000,
			});

			assert.equal(usage.contextTokens, 7_000);
			assert.equal(usage.contextWindow, 200_000);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("takes transcript counts only from the launch model's own snapshot", () => {
		const dir = createTestDir();

		try {
			// Real sessions store the bare model id; a provider-prefixed transcript
			// model doubles the prefix and never matches the launch ref.
			const prefixed = writeChildSession(dir, [
				assistantEntry({ totalTokens: 5_000 }, { provider: "anthropic", model: "anthropic/claude-x" }),
			]);

			const noUsage = resolveFinalContextUsage(makeRunningWithRef(prefixed), { reason: "done", exitCode: 0 });
			assert.equal(noUsage.contextTokens, undefined);

			const bare = writeChildSession(dir, [
				assistantEntry({ totalTokens: 6_000 }, { provider: "anthropic", model: "claude-x" }),
			]);

			const matched = resolveFinalContextUsage(makeRunningWithRef(bare), { reason: "done", exitCode: 0 });
			assert.equal(matched.contextTokens, 6_000);
			assert.equal(matched.contextWindow, 200_000);

			const foreign = writeChildSession(dir, [
				assistantEntry({ totalTokens: 7_000 }, { provider: "openai", model: "gpt-9" }),
			]);

			const mismatched = resolveFinalContextUsage(makeRunningWithRef(foreign), { reason: "done", exitCode: 0 });
			assert.equal(mismatched.contextTokens, undefined);

			const anonymous = writeChildSession(dir, [assistantEntry({ totalTokens: 8_000 })]);
			const unidentified = resolveFinalContextUsage(makeRunningWithRef(anonymous), { reason: "done", exitCode: 0 });
			assert.equal(unidentified.contextTokens, undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("reads no transcript counts without a window, session, or readable file", () => {
		const dir = createTestDir();

		try {
			const bare = writeChildSession(dir, [
				assistantEntry({ totalTokens: 6_000 }, { provider: "anthropic", model: "claude-x" }),
			]);

			const noWindow = resolveFinalContextUsage(
				{ ...makeRunningWithRef(bare), modelContextWindow: undefined },
				{ reason: "done", exitCode: 0 },
			);

			assert.equal(noWindow.contextTokens, undefined);

			const isolated = resolveFinalContextUsage(
				{ ...makeRunningWithRef(bare), noSession: true },
				{ reason: "done", exitCode: 0 },
			);

			assert.equal(isolated.contextTokens, undefined);

			const gone = resolveFinalContextUsage(makeRunningWithRef(join(dir, "missing.jsonl")), {
				reason: "done",
				exitCode: 0,
			});

			assert.equal(gone.contextTokens, undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("marks a child that failed while its context was spent", () => {
		const dir = createTestDir();

		try {
			const usage = resolveFinalContextUsage(makeRunning(join(dir, "none.jsonl")), {
				reason: "done",
				exitCode: 1,
				completionReason: "context-pressure-failure",
			});

			assert.equal(usage.contextExhausted, true);
			assert.equal(usage.contextWarned, undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("renders the usage line, with the wrap-up note only for a clean instructed stop", () => {
		const plain = formatFinalContextUsage({ contextTokens: 91_000, contextWindow: 200_000 });
		assert.equal(plain, "\n\nSub-agent context: 91K/200K tokens (45%) used at finish.");

		const mega = formatFinalContextUsage({ contextTokens: 1_000_000, contextWindow: 1_000_000 });
		assert.equal(mega, "\n\nSub-agent context: 1M/1M tokens (100%) used at finish.");

		const reassured = formatFinalContextUsage({ contextTokens: 91_000, contextWindow: 200_000, contextWarned: true });
		assert.match(reassured, /used at finish\. It stopped early as instructed/);

		const failedAfterWarning = formatFinalContextUsage({
			contextTokens: 91_000,
			contextWindow: 200_000,
			contextWarned: true,
			errorMessage: "boom",
		});

		assert.equal(failedAfterWarning, "\n\nSub-agent context: 91K/200K tokens (45%) used at finish.");
	});

	void it("explains an instructed stop even without usable counts", () => {
		const notice = formatContextExitNotice({ contextWarned: true });
		assert.match(notice, /^\n\nSub-agent stopped early as instructed/);

		assert.equal(formatFinalContextUsage({ contextWarned: true }), notice);
		assert.equal(formatFinalContextUsage({}), "");
		assert.equal(formatFinalContextUsage({ contextWarned: true, errorMessage: "boom" }), "");
	});

	void it("formats sub-kilobyte counts without a unit", () => {
		const small = formatFinalContextUsage({ contextTokens: 750, contextWindow: 200_000 });
		assert.equal(small, "\n\nSub-agent context: 750/200K tokens (0%) used at finish.");
	});

	void it("omits the session reference when it is absent or suppressed", () => {
		assert.equal(formatSessionRef({ contextTokens: 1, contextWindow: 1 }), "");
		assert.equal(
			formatSessionRef({ contextTokens: 1, contextWindow: 1, sessionFile: "/s.jsonl", contextWarned: true }),
			"",
		);
	});

	void it("renders M decimals and the 1K boundary with the shared compact convention", () => {
		assert.equal(
			formatFinalContextUsage({ contextTokens: 2_340_000, contextWindow: 4_000_000 }),
			"\n\nSub-agent context: 2.3M/4M tokens (58%) used at finish.",
		);
		assert.equal(
			formatFinalContextUsage({ contextTokens: 1_000, contextWindow: 200_000 }),
			"\n\nSub-agent context: 1K/200K tokens (0%) used at finish.",
		);
		// A zero used-count is a valid finite number, not an unusable one.
		assert.equal(
			formatFinalContextUsage({ contextTokens: 0, contextWindow: 200_000 }),
			"\n\nSub-agent context: 0/200K tokens (0%) used at finish.",
		);
		// The window schema excludes only 0 itself; the smallest positive window renders.
		assert.equal(
			formatFinalContextUsage({ contextTokens: 1, contextWindow: 1 }),
			"\n\nSub-agent context: 1/1 tokens (100%) used at finish.",
		);
	});

	void it("accepts a zero-token exit sidecar as authoritative", () => {
		const dir = createTestDir();

		try {
			const file = writeChildSession(dir, [
				assistantEntry({ totalTokens: 6_000 }, { provider: "anthropic", model: "claude-x" }),
			]);

			const usage = resolveFinalContextUsage(makeRunningWithRef(file), {
				reason: "done",
				exitCode: 0,
				contextTokens: 0,
				contextWindow: 200_000,
			});

			assert.equal(usage.contextTokens, 0);
			assert.equal(usage.contextWindow, 200_000);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("renders nothing when only the window is usable", () => {
		assert.equal(formatFinalContextUsage({ contextWindow: 200_000 }), "");
	});

	void it("attributes nothing when both the launch ref and the snapshot identity are absent", () => {
		const dir = createTestDir();

		try {
			const file = writeChildSession(dir, [assistantEntry({ totalTokens: 9_000 })]);

			const usage = resolveFinalContextUsage(makeRunning(file), { reason: "done", exitCode: 0 });

			assert.equal(usage.contextTokens, undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("skips pre-launch entries when counting transcript usage", () => {
		const dir = createTestDir();

		try {
			const file = writeChildSession(dir, [
				assistantEntry({ totalTokens: 111 }, { provider: "anthropic", model: "claude-x" }),
				{ type: "custom", customType: "pi-subagents_launch_metadata", data: { name: "child" } },
			]);

			const usage = resolveFinalContextUsage(
				{ ...makeRunningWithRef(file), launchEntryCount: 2 },
				{
					reason: "done",
					exitCode: 0,
				},
			);

			assert.equal(usage.contextTokens, undefined, "pre-launch snapshots are not the child's usage");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("reads no transcript counts when the launch ref is absent, and defaults unrecorded launch entries", () => {
		const dir = createTestDir();

		try {
			const file = writeChildSession(dir, [
				assistantEntry({ totalTokens: 6_000 }, { provider: "anthropic", model: "claude-x" }),
			]);

			// No launch model ref: the transcript snapshot cannot be attributed.
			const noRef = resolveFinalContextUsage(makeRunning(file), { reason: "done", exitCode: 0 });
			assert.equal(noRef.contextTokens, undefined);
			assert.equal(noRef.contextWindow, undefined);

			// A missing launchEntryCount reads like zero pre-launch entries.
			const counted = resolveFinalContextUsage(
				{ ...makeRunningWithRef(file), launchEntryCount: undefined },
				{ reason: "done", exitCode: 0 },
			);

			assert.equal(counted.contextTokens, 6_000);
			assert.equal(counted.contextWindow, 200_000);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
