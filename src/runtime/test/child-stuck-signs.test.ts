import { formatRosterLine, formatStatusDigest, type ObservedChild } from "../child-observation.ts";
import type { ChildStateRead, ChildStateSnapshot } from "../../session/child-state-sidecar.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { childStateFixture, OBSERVATION_T0 } from "../../../test/support/observation-sessions.ts";

function child() {
	const observedChild: ObservedChild = {
		id: "a1b2",
		name: "auth-scout",
		agent: "scout",
		mode: "background",
		startTime: OBSERVATION_T0 - 60_000,
		sessionFile: join(createTestDir(), "child.jsonl"),
	};

	return observedChild;
}

function ok(state: ChildStateSnapshot) {
	const childStateRead: ChildStateRead = { kind: "ok", raw: JSON.stringify(state), state };

	return childStateRead;
}

function flagsOf(overrides: Partial<ChildStateSnapshot>, afterMs = 0, alive = true) {
	const line = formatRosterLine(child(), ok(childStateFixture(overrides)), {
		now: OBSERVATION_T0 + afterMs,
		isProcessAlive: () => alive,
	});

	return line.split(" · ").at(-1) ?? "";
}

const SECOND = 1000;

function context(percent: number) {
	const result: Partial<ChildStateSnapshot> = { context: { tokens: percent * 2000, window: 200_000, percent } };

	return result;
}

void describe("stuck signs in the roster and the status digest", () => {
	void it("shows the same call with the same result from 3 in a row", () => {
		const streak = { kind: "same-result" as const, name: "read", args: '{"path":"a.ts"}', count: 2 };

		assert.equal(flagsOf({ callStreak: streak }), "background");
		assert.equal(flagsOf({ callStreak: { ...streak, count: 3 } }), "background, repeated 3x: read");
	});

	void it("shows the same call failing from 3 in a row", () => {
		const streak = { kind: "same-failure" as const, name: "flaky_probe", args: "{}", count: 2 };

		assert.equal(flagsOf({ callStreak: streak }), "background");
		assert.equal(flagsOf({ callStreak: { ...streak, count: 7 } }), "background, failing 7x: flaky_probe");
	});

	void it("shows no activity past 60 s, scaled 2x, 5x and 10x for medium, high and xhigh thinking", () => {
		const cases: Array<[string | undefined, number, string]> = [
			[undefined, 60, "1m 5s"],
			["off", 60, "1m 5s"],
			["low", 60, "1m 5s"],
			["medium", 120, "2m 5s"],
			["high", 300, "5m 5s"],
			["xhigh", 600, "10m 5s"],
		];

		for (const [thinkingLevel, limitSeconds, shown] of cases) {
			const state = { state: "waiting-model" as const, thinkingLevel };

			assert.equal(flagsOf(state, limitSeconds * SECOND), "background", `${thinkingLevel}: at the limit`);
			assert.equal(
				flagsOf(state, (limitSeconds + 5) * SECOND),
				`background, no activity ${shown}`,
				`${thinkingLevel}: past the limit`,
			);
		}
	});

	void it("leaves the open tool's age as information: no inactivity sign while a call runs", () => {
		const runningTools = [{ id: "c1", name: "bash", args: '{"command":"npm test"}', startedAt: OBSERVATION_T0 }];

		const line = formatRosterLine(child(), ok(childStateFixture({ runningTools })), {
			now: OBSERVATION_T0 + 1800 * SECOND,
			isProcessAlive: () => true,
		});

		assert.equal(line, "auth-scout [a1b2] (scout) · running tools 30m 0s · bash 30m 0s · background");
	});

	void it("shows no inactivity sign for an idle or exited child: its run is over", () => {
		assert.equal(flagsOf({ state: "idle" }, 600 * SECOND), "background");
		assert.equal(flagsOf({ state: "exited" }, 600 * SECOND, false), "background");
	});

	void it("shows context use at 90% or more", () => {
		assert.equal(flagsOf(context(89.9)), "background");
		assert.equal(flagsOf(context(90)), "background, context 90%");
	});

	void it("shows no signs from a stale state file", () => {
		const streak = { kind: "same-failure" as const, name: "flaky_probe", args: "{}", count: 5 };

		assert.equal(flagsOf({ callStreak: streak, state: "tools" }, 0, false), "background, stale");
	});

	void it("lists the signs in the status digest's flags line", () => {
		const state = childStateFixture({
			state: "waiting-model",
			callStreak: { kind: "same-failure", name: "flaky_probe", args: '{"target":"db"}', count: 4 },
			lastError: { source: "flaky_probe", message: "connection refused", at: OBSERVATION_T0 },
			context: { tokens: 184_000, window: 200_000, percent: 92 },
		});

		const digest = formatStatusDigest(child(), ok(state), {
			now: OBSERVATION_T0 + 90 * SECOND,
			isProcessAlive: () => true,
		});

		assert.equal(digest.split("\n").at(-1), "flags: failing 4x: flaky_probe, no activity 1m 30s, context 92%");
		assert.ok(Buffer.byteLength(digest) <= 1024);
	});
});
