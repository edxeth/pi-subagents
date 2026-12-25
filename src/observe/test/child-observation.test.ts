import { formatRosterLine, formatSummary, statusFingerprint, summaryDisplay } from "../child-observation.ts";
import type { ObservedChild } from "../child-state-health.ts";
import { readHistoryIndex } from "../history/session-history-index.ts";
import type { ChildInterrupt, ChildStateRead, ChildStateSnapshot } from "../../child-state/child-state-sidecar.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import {
	childStateFixture,
	codemodeNestedSession,
	longStreamingReplySession,
	OBSERVATION_T0,
	ObservationSession,
	toolCallBlock,
} from "../../../test/support/observation-sessions.ts";

const ALIVE = { isProcessAlive: () => true };

function child(overrides: Partial<ObservedChild> = {}) {
	const observedChild: ObservedChild = {
		id: "a1b2",
		name: "auth-scout",
		agent: "scout",
		mode: "background",
		startTime: OBSERVATION_T0 - 60_000,
		sessionFile: join(createTestDir(), "child.jsonl"),
		...overrides,
	};

	return observedChild;
}

function ok(state: ChildStateSnapshot) {
	const childStateRead: ChildStateRead = { kind: "ok", raw: JSON.stringify(state), state };

	return childStateRead;
}

function clockAt(offsetMs: number, alive = true) {
	return { now: OBSERVATION_T0 + offsetMs, isProcessAlive: () => alive };
}

void describe("roster lines for direct children", () => {
	void it("names the child, its state and age, its current tool and age, context use and flags", () => {
		const { state } = codemodeNestedSession();
		state.context = { tokens: 68_000, window: 200_000, percent: 34 };
		const line = formatRosterLine(child(), ok(state), clockAt(65_000));

		assert.equal(line, "auth-scout [a1b2] (scout) · running tools 1m 5s · bash running 59s · ctx 34% · background");
	});

	void it("names the tool of a dead child as last known, as the user view does, never as running", () => {
		const { state } = codemodeNestedSession();
		const line = formatRosterLine(child(), ok({ ...state, pid: 999_999 }), clockAt(65_000, false));

		assert.match(line, / · last known: bash, started 59s ago · /);
		assert.doesNotMatch(line, /bash running/);
	});

	void it("says when the state is unknown", () => {
		assert.equal(
			formatRosterLine(child({ noSession: true, mode: "interactive" }), { kind: "missing" }, clockAt(0)),
			"auth-scout [a1b2] (scout) · state unknown · interactive, no-session",
		);
	});
});

void describe("summary of one member (plan 3.1)", () => {
	void it("shows the running call with its step number, its full arguments and its output so far, and the next calls", () => {
		const session = new ObservationSession();
		session.user("Survey.");
		session.assistant([toolCallBlock("cm", "codemode", { code: "await tools.bash(...)" })]);
		const observed = child();
		session.write(observed.sessionFile);

		const state = childStateFixture({
			turns: 2,
			toolCalls: 3,
			nestedToolCalls: 1,
			runningTools: [
				{ id: "cm", name: "codemode", args: '{"code":"await tools.bash(...)"}', startedAt: OBSERVATION_T0 },
				{
					id: "cm/2",
					name: "bash",
					args: JSON.stringify({ command: "npm test \\\n  -- --runInBand", timeout: 600 }),
					startedAt: OBSERVATION_T0 + 4000,
					parentId: "cm",
					output: "ok 1\nok 2\u001b[0m",
					outputAt: OBSERVATION_T0 + 50_000,
				},
			],
			recentToolCalls: [{ name: "read", args: "{}", isError: false, endedAt: OBSERVATION_T0 + 2000, nested: true }],
			lastError: { source: "edit", message: "oldText not found", at: OBSERVATION_T0 - 40_000 },
			outputLines: ["Surveying the history now."],
			context: { tokens: 68_000, window: 200_000, percent: 34 },
			thinkingLevel: "high",
		});

		const summary = formatSummary(observed, ok(state), clockAt(65_000), readHistoryIndex(observed.sessionFile));

		assert.deepEqual(summary.split("\n").slice(1), [
			"state: running tools since 1m 5s ago",
			"running: 2.2 bash · call running 1m 1s (inside 2 codemode, running 1m 5s) · 0 more running".replace(
				" · 0 more running",
				"",
			),
			"  command:",
			"    npm test \\",
			"      -- --runInBand",
			"  timeout: 600",
			"  output so far (last 2 KB, last output 15s ago):",
			"  | ok 1",
			"  | ok 2\\u001b[0m",
			"total runtime 2m 5s · last activity 1m 5s ago · last finished step 1m 3s ago · turns 2 · steps 2 · tool calls 3 (1 nested)",
			"context: 68000 tokens (34%) · thinking high",
			'last failure: edit: "oldText not found" (1m 45s ago)',
			'last reply: "Surveying the history now."',
			'Next: subagent_status({ who: "a1b2", steps: "-20" }) lists its last 20 steps · subagent_status({ who: "a1b2", search: "<pattern>" }) searches the steps of its session. To stop the running call and give new direction: subagent_message({ to: "a1b2", kind: "interrupt", message: "…" }). To let the command run on as a job of the child while the child goes on: subagent_message({ to: "a1b2", kind: "background", message: "…" }).',
		]);
	});

	void it("offers to open a running top-level call, and marks arguments the child cut at 2 KB", () => {
		const session = new ObservationSession();
		session.assistant([toolCallBlock("c1", "bash", { command: "x" })]);
		const observed = child();
		session.write(observed.sessionFile);

		const state = childStateFixture({
			runningTools: [{ id: "c1", name: "bash", args: `{"command":"${"y".repeat(50)}…`, startedAt: OBSERVATION_T0 }],
		});

		const summary = formatSummary(observed, ok(state), clockAt(5000), readHistoryIndex(observed.sessionFile));

		assert.match(summary, /^running: 1 bash · call running 5s$/m);
		assert.match(summary, /^ {2}\(arguments cut at 2 KB: open the entry for all of them\)$/m);
		assert.match(summary, /^ {2}no output yet$/m);
		assert.match(summary, /Next: subagent_status\(\{ who: "a1b2", open: "1" \}\) shows the running call in full · /);
	});

	void it("names the first step after the model and thinking settings Pi records first (live status finding 3)", () => {
		const session = new ObservationSession();
		session.append({ type: "model_change", provider: "openai", modelId: "gpt-x" });
		session.append({ type: "thinking_level_change", thinkingLevel: "high" });
		session.user("Survey.");
		session.assistant([toolCallBlock("c1", "bash", { command: "x" })]);
		const observed = child();
		session.write(observed.sessionFile);

		const summary = formatSummary(
			observed,
			ok(childStateFixture()),
			clockAt(5000),
			readHistoryIndex(observed.sessionFile),
		);

		assert.match(summary, / · steps 4 \(from step 3; the steps before it are model and thinking settings\) · /);
		assert.match(summary, /subagent_status\(\{ who: "a1b2", open: "3" \}\) shows its first step/);
	});

	void it("names the running call's step number in the user view's headline", () => {
		const session = new ObservationSession();
		session.user("Survey.");
		session.assistant([toolCallBlock("c1", "bash", { command: "x" })]);
		const observed = child();
		session.write(observed.sessionFile);
		const history = readHistoryIndex(observed.sessionFile);

		const top = childStateFixture({
			runningTools: [{ id: "c1", name: "bash", args: '{"command":"x"}', startedAt: OBSERVATION_T0 }],
		});

		const display = summaryDisplay(observed, ok(top), clockAt(5000), history);
		assert.equal(display.kind === "summary" ? display.headline : "", "#2 bash running 5s · no output yet");
	});

	void it("shows a long streaming reply as streaming, not as a running tool", () => {
		const { state } = longStreamingReplySession();
		const summary = formatSummary(child(), ok(state), clockAt(180_000));

		assert.match(summary, /^state: streaming a reply since 2m 57s ago$/m);
		assert.doesNotMatch(summary, /^running:/m);
		assert.doesNotMatch(summary, /interrupt/, "no running call to stop");
	});

	void it("says the state is unknown when the state file is missing or unreadable", () => {
		assert.match(formatSummary(child(), { kind: "missing" }, clockAt(0)), /^state: unknown \(no state file yet/m);
		assert.match(
			formatSummary(child(), { kind: "unreadable", reason: "not JSON" }, clockAt(0)),
			/^state: unknown \(state file unreadable: not JSON\)$/m,
		);
	});

	void it("marks a state file from an earlier run, or from a process that died without an exit, as stale", () => {
		const earlier = childStateFixture({ updatedAt: OBSERVATION_T0 - 120_000 });
		assert.match(
			formatSummary(child(), ok(earlier), clockAt(0)),
			/^state: stale \(written by an earlier run of this session\)/m,
		);

		const dead = childStateFixture({ pid: 999_999 });
		assert.match(
			formatSummary(child(), ok(dead), clockAt(0, false)),
			/^state: stale \(process 999999 ended without recording its exit\)/m,
		);
		assert.match(formatRosterLine(child(), ok(dead), clockAt(0, false)), /· background, stale$/);
	});

	void it("shows a new generation after a reload or resume", () => {
		const before = formatSummary(child(), ok(childStateFixture({ generation: "4242.1" })), clockAt(0));

		assert.match(before.split("\n")[0], /generation 4242\.1$/);
	});
});

function interruptLine(interrupt: ChildInterrupt, offsetMs: number) {
	const summary = formatSummary(child(), ok(childStateFixture({ interrupt })), clockAt(offsetMs));

	return summary.split("\n").find((line) => line.startsWith("interrupt: "));
}

void describe("interrupt acknowledgement in the summary (plan 4 step 6)", () => {
	const stopped = [{ name: "bash", args: '{"command":"npm test"}', ranMs: 125_000 }];

	void it("renders the three fixed texts", () => {
		assert.equal(
			interruptLine({ letterId: "l", at: OBSERVATION_T0, stopped, resumedAt: OBSERVATION_T0 + 10 }, 60_000),
			'interrupt: stopped bash {"command":"npm test"} after 2m 5s, message delivered',
		);
		assert.equal(
			interruptLine({ letterId: "l", at: OBSERVATION_T0, stopped }, 10_000),
			'interrupt: not stopped yet (bash {"command":"npm test"} still running 2m 15s)',
		);
		assert.equal(
			interruptLine({ letterId: "l", at: OBSERVATION_T0, stopped: [], resumedAt: OBSERVATION_T0 }, 0),
			"interrupt: delivered without stopping (child was idle or holding)",
		);
	});

	void it("shows the interrupt line in the summary", () => {
		const state = childStateFixture({ interrupt: { letterId: "l", at: OBSERVATION_T0, stopped: [] } });

		assert.match(formatSummary(child(), ok(state), clockAt(0)), /^interrupt: delivered without stopping/m);
	});
});

function fingerprint(state: ChildStateSnapshot) {
	return statusFingerprint(child(), ok(state), ALIVE);
}

void describe("the unchanged rule compares progress, not the raw state file (plan 3.6)", () => {
	void it("ignores rewrites without progress and sees new output, new counts and a new generation", () => {
		const running = [
			{ id: "c", name: "bash", args: "{}", startedAt: OBSERVATION_T0, output: "a", outputAt: 5, outputRevision: 1 },
		];

		const base = childStateFixture({ runningTools: running });

		assert.equal(
			fingerprint(base),
			fingerprint({
				...base,
				updatedAt: base.updatedAt + 500,
				lastActivityAt: 9,
				context: { tokens: 1, window: 2, percent: 50 },
			}),
			"a rewrite with the same progress is unchanged",
		);
		assert.notEqual(
			fingerprint(base),
			fingerprint({ ...base, runningTools: [{ ...running[0], output: "ab", outputAt: 6, outputRevision: 2 }] }),
		);
		assert.notEqual(fingerprint(base), fingerprint({ ...base, toolCalls: base.toolCalls + 1 }));
		assert.notEqual(fingerprint(base), fingerprint({ ...base, generation: "4242.2" }));
		assert.notEqual(fingerprint(base), fingerprint({ ...base, interrupt: { letterId: "l", at: 1, stopped: [] } }));
	});
});
