import {
	formatRosterLine,
	formatStatusDigest,
	formatStepsView,
	type ObservedChild,
	statusFingerprint,
} from "../child-observation.ts";
import { type ChildStateRead, type ChildStateSnapshot } from "../../session/child-state-sidecar.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import {
	childStateFixture,
	codemodeNestedSession,
	longStreamingReplySession,
	OBSERVATION_T0,
	ObservationSession,
	sequentialToolsSession,
	textBlock,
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

		assert.equal(line, "auth-scout [a1b2] (scout) · running tools 1m 5s · bash 59s · ctx 34% · background");
	});

	void it("says when the state is unknown", () => {
		assert.equal(
			formatRosterLine(child({ noSession: true, mode: "interactive" }), { kind: "missing" }, clockAt(0)),
			"auth-scout [a1b2] (scout) · state unknown · interactive, no-session",
		);
	});
});

void describe("status digest", () => {
	void it("reports the running tool with its argument preview and elapsed time, activity, counts and context", () => {
		const { state } = codemodeNestedSession();
		Object.assign(state, {
			lastActivityAt: OBSERVATION_T0 + 4000,
			context: { tokens: 68_000, window: 200_000, percent: 34 },
			thinkingLevel: "high",
			recentToolCalls: [
				{
					name: "read",
					args: '{"path":"README.md"}',
					isError: false,
					endedAt: OBSERVATION_T0 - 5000,
					durationMs: 120,
					nested: false,
				},
			],
			lastError: { source: "edit", message: "oldText not found", at: OBSERVATION_T0 - 40_000 },
			outputLines: ["Surveying the history now."],
		});
		const digest = formatStatusDigest(child(), ok(state), clockAt(65_000));

		assert.equal(
			digest,
			[
				"auth-scout [a1b2] (scout) · background · generation " + state.generation,
				"state: running tools for 1m 5s",
				'running: bash {"command":"git log"} · 59s (inside codemode call-cm, running 1m 3s)',
				"last activity: 1m 1s ago · turns 3 · tool calls 3 (2 nested)",
				"context: 68000 tokens (34%) · thinking high",
				'last calls: read {"path":"README.md"} ok 0.1s',
				'last failure: edit: "oldText not found" (1m 45s ago)',
				"output:",
				"  | Surveying the history now.",
			].join("\n"),
		);
	});

	void it("shows a long streaming reply as streaming, not as a running tool", () => {
		const { state } = longStreamingReplySession();
		const digest = formatStatusDigest(child(), ok(state), clockAt(180_000));

		assert.match(digest, /^state: streaming a reply for 2m 57s$/m);
		assert.doesNotMatch(digest, /^running:/m);
	});

	void it("stays within about 1 KB by keeping fewer output lines", () => {
		const long = "y".repeat(400);

		const state = childStateFixture({
			runningTools: [{ id: "c", name: "bash", args: long, startedAt: OBSERVATION_T0 }],
			recentToolCalls: [1, 2, 3].map((n) => ({
				name: `tool${n}`,
				args: long,
				isError: true,
				endedAt: OBSERVATION_T0,
				nested: false,
			})),
			lastError: { source: "bash", message: long, at: OBSERVATION_T0 },
			outputLines: [1, 2, 3, 4, 5].map((n) => `${n} ${long}`),
			context: { tokens: 1, window: 2, percent: 50 },
			thinkingLevel: "xhigh",
		});

		const digest = formatStatusDigest(child({ name: "n".repeat(80), agent: "a".repeat(80) }), ok(state), clockAt(1000));

		assert.ok(Buffer.byteLength(digest) <= 1024, `digest is ${Buffer.byteLength(digest)} bytes`);
		assert.match(digest, /^ {2}\| 5 y+…$/m, "the newest output line stays");
	});

	void it("says the state is unknown when the state file is missing or unreadable", () => {
		assert.match(formatStatusDigest(child(), { kind: "missing" }, clockAt(0)), /^state: unknown \(no state file yet/m);
		assert.match(
			formatStatusDigest(child(), { kind: "unreadable", reason: "not JSON" }, clockAt(0)),
			/^state: unknown \(state file unreadable: not JSON\)$/m,
		);
	});

	void it("marks a state file from an earlier run, or from a process that died without an exit, as stale", () => {
		const earlier = childStateFixture({ updatedAt: OBSERVATION_T0 - 120_000 });
		assert.match(
			formatStatusDigest(child(), ok(earlier), clockAt(0)),
			/^state: stale \(written by an earlier run of this session\)/m,
		);

		const dead = childStateFixture({ pid: 999_999 });
		assert.match(
			formatStatusDigest(child(), ok(dead), clockAt(0, false)),
			/^state: stale \(process 999999 ended without recording its exit\)/m,
		);
		assert.match(formatRosterLine(child(), ok(dead), clockAt(0, false)), /· background, stale$/);
	});

	void it("shows a new generation after a reload or resume", () => {
		const before = formatStatusDigest(child(), ok(childStateFixture({ generation: "4242.1" })), clockAt(0));
		const after = formatStatusDigest(child(), ok(childStateFixture({ generation: "4242.2" })), clockAt(0));

		assert.match(before, /generation 4242\.1$/m);
		assert.match(after, /generation 4242\.2$/m);
		assert.notEqual(
			statusFingerprint(child(), ok(childStateFixture({ generation: "4242.1" })), ALIVE),
			statusFingerprint(child(), ok(childStateFixture({ generation: "4242.2" })), ALIVE),
		);
	});
});

function writtenChild(session: ObservationSession) {
	const observed = child();
	session.write(observed.sessionFile);

	return observed;
}

void describe("steps view", () => {
	void it("lists the newest records and marks dropped older ones", () => {
		const session = new ObservationSession();

		for (let n = 1; n <= 25; n++) session.assistant([textBlock(`reply ${n}`)]);
		const view = formatStepsView(writtenChild(session), ok(childStateFixture()), 20, clockAt(0));
		const lines = view.split("\n");

		assert.equal(lines[0], "auth-scout [a1b2] (scout) steps along the active branch, oldest first:");
		assert.equal(lines[1], "… 5 older records dropped");
		assert.equal(lines[2], '12:00:05 assistant: "reply 6" (7 chars)');
		assert.equal(lines.at(-1), '12:00:24 assistant: "reply 25" (8 chars)');
	});

	void it("keeps within 4 KiB by default and 16 KiB at the largest limit", () => {
		const session = new ObservationSession();

		for (let n = 1; n <= 100; n++) session.assistant([textBlock(`${n} ${"z".repeat(300)}`)]);
		const observed = writtenChild(session);
		const byDefault = formatStepsView(observed, ok(childStateFixture()), 20, clockAt(0));
		const largest = formatStepsView(observed, ok(childStateFixture()), 80, clockAt(0));

		assert.ok(Buffer.byteLength(byDefault) <= 4096, `default view is ${Buffer.byteLength(byDefault)} bytes`);
		assert.ok(Buffer.byteLength(largest) <= 16_384, `largest view is ${Buffer.byteLength(largest)} bytes`);
		assert.ok(largest.split("\n").length > byDefault.split("\n").length);
		assert.match(byDefault, /^… \d+ older records dropped$/m);
	});

	void it("labels the running call from the state file", () => {
		const { session, state } = sequentialToolsSession();
		const view = formatStepsView(writtenChild(session), ok(state), 20, clockAt(0));

		assert.match(view, /npm run typecheck"\} → running$/m);
	});

	void it("gives no-session children status only", () => {
		const view = formatStepsView(
			child({ noSession: true }),
			ok(childStateFixture({ transcript: false })),
			20,
			clockAt(0),
		);

		assert.match(view, /^steps: not available: this child runs with no-session and writes no transcript\. Status:$/m);
		assert.match(view, /^state: running tools for/m);
	});

	void it("says when the transcript does not exist yet", () => {
		assert.match(formatStepsView(child(), ok(childStateFixture()), 20, clockAt(0)), /no transcript yet/);
	});
});
