// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "./support/index.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

let queries: { findRosterContent: (sessionDir: string) => string | null };

let dir = "";

let sessions = "";

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "session-queries-"));
	sessions = join(dir, "sessions");
	mkdirSync(sessions);
	queries = await import(`../scripts/live-test-session-queries.mjs?ts=${Date.now()}`);
});

afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = "";
	sessions = "";
});

function writeSession(name: string, lines: readonly string[]): string {
	const path = join(sessions, name);

	writeFileSync(path, `${lines.join("\n")}\n`);

	return path;
}

const rosterEvent = (content: string, wrapped: boolean): string =>
	JSON.stringify(
		wrapped
			? { type: "message", message: { role: "user", customType: "subagent_roster", content } }
			: { type: "custom", customType: "subagent_roster", content },
	);

void describe("findRosterContent", () => {
	void it("finds the roster payload in message-wrapped and flat custom events", () => {
		const wrapped = writeSession("a.jsonl", [
			JSON.stringify({ type: "session", cwd: "/x" }),
			rosterEvent('{"agents":["alpha"]}', true),
		]);

		assert.equal(queries.findRosterContent(sessions), '{"agents":["alpha"]}');

		// The flat event alone in the directory, so only the flat form can supply the payload.
		rmSync(wrapped);
		writeSession("b.jsonl", [rosterEvent('{"agents":["beta"]}', false)]);

		assert.equal(queries.findRosterContent(sessions), '{"agents":["beta"]}');
	});

	void it("returns the first roster payload of a file and skips later ones", () => {
		writeSession("first.jsonl", [rosterEvent('{"n":1}', true), rosterEvent('{"n":2}', true)]);

		assert.equal(queries.findRosterContent(sessions), '{"n":1}');
	});

	void it("returns null when no session carries a roster and for a directory without files", () => {
		writeSession("plain.jsonl", [JSON.stringify({ type: "session", cwd: "/x" })]);

		assert.equal(queries.findRosterContent(sessions), null);

		mkdirSync(join(dir, "empty"));

		assert.equal(queries.findRosterContent(join(dir, "empty")), null);
	});

	void it("ignores events whose roster content is not a JSON string", () => {
		writeSession("nonstring.jsonl", [
			JSON.stringify({ type: "custom", customType: "subagent_roster", content: { agents: ["x"] } }),
			JSON.stringify({ type: "custom", customType: "subagent_roster", content: undefined }),
		]);

		assert.equal(queries.findRosterContent(sessions), null);
	});

	void it("skips malformed lines while still finding a valid roster in the same file", () => {
		writeSession("mixed.jsonl", ["not-json", rosterEvent('{"ok":true}', false)]);

		assert.equal(queries.findRosterContent(sessions), '{"ok":true}');
	});

	void it("surfaces the ENOENT of a missing session directory", () => {
		const missing = join(dir, "absent");

		assert.throws(
			() => queries.findRosterContent(missing),
			(error: NodeJS.ErrnoException) => error.code === "ENOENT",
		);
	});
});
