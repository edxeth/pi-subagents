import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assert, createTestDir, describe, it, join, writeExecutable, writeFileSync } from "../support/index.ts";

// Contract: README "Background children". The reaper a hosted child starts removes the child's terminal once it
// finishes, and leaves alone a terminal that is gone already or names another owner.

const REAPER = fileURLToPath(new URL("../../src/mux/herdr-core-reaper.mjs", import.meta.url));

const OWNER = "4242@box";

interface FakeTerminal {
	/** The `get` call from which the terminal reports finished; earlier ones report it live. */
	finishAfter: number;
	ownerOnTerminal?: string;
	/** Whether the terminal still carries the hosted marker; it does unless false. */
	marker?: boolean;
	missing?: boolean;
	rmExit?: number;
}

/**
 * Run the reaper against a fake herdr-core whose terminal t7 behaves as `terminal` says, with this deadline, or with
 * `args` in place of the usual four arguments.
 */
function runReaper(terminal: FakeTerminal, deadlineMs = 5000, args?: string[]) {
	const dir = createTestDir();
	const log = join(dir, "calls.log");

	const binary = writeExecutable(
		dir,
		"herdr-core",
		`#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$1" in
  get)
    n=$(cat "${dir}/gets" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${dir}/gets"
    if [ -f "${dir}/missing" ]; then printf '%s\\n' '{"error":{"kind":"not_found","message":"no terminal","hint":"x"}}' >&2; exit 3; fi
    state=live; [ "$n" -ge ${terminal.finishAfter} ] && state=finished
    printf '{"address":"t7","state":"%s","labels":{${terminal.marker === false ? "" : '"pi-subagents.background.v1":"1",'}"pi-subagents.owner.v1":"%s"}}\\n' "$state" "${terminal.ownerOnTerminal ?? OWNER}"
    ;;
  rm) exit ${terminal.rmExit ?? 0} ;;
esac
`,
	);

	if (terminal.missing) writeFileSync(join(dir, "missing"), "");

	const result = spawnSync(process.execPath, [REAPER, ...(args ?? [binary, "t7", OWNER, String(deadlineMs)])], {
		encoding: "utf8",
	});

	const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];

	return { status: result.status, stderr: result.stderr, calls };
}

void describe("hosted terminal reaper", () => {
	void it("removes the terminal once it finishes", () => {
		const { status, calls } = runReaper({ finishAfter: 3 });

		assert.equal(status, 0);
		assert.deepEqual(calls, ["get t7 --json", "get t7 --json", "get t7 --json", "rm t7"]);
	});

	void it("removes nothing when the terminal is gone already", () => {
		const { status, calls } = runReaper({ finishAfter: 1, missing: true });

		assert.equal(status, 0);
		assert.deepEqual(calls, ["get t7 --json"]);
	});

	void it("leaves a terminal that names another owner", () => {
		const { status, calls } = runReaper({ finishAfter: 1, ownerOnTerminal: "1@box" });

		assert.equal(status, 0);
		assert.deepEqual(calls, ["get t7 --json"]);
	});

	void it("leaves a terminal that no longer carries the hosted marker", () => {
		const { status, calls } = runReaper({ finishAfter: 1, marker: false });

		assert.equal(status, 0);
		assert.deepEqual(calls, ["get t7 --json"]);
	});

	void it("refuses a terminal of another machine without asking herdr-core", () => {
		const { status, calls } = runReaper({ finishAfter: 1 }, 5000, ["herdr-core", "vps/t7", OWNER, "5000"]);

		assert.equal(status, 2);
		assert.deepEqual(calls, []);
	});

	void it("counts a terminal removed between its read and its removal as removed", () => {
		assert.equal(runReaper({ finishAfter: 1, rmExit: 3 }).status, 0);
	});

	void it("fails when herdr-core refuses the removal", () => {
		const { status, stderr } = runReaper({ finishAfter: 1, rmExit: 5 });

		assert.equal(status, 1);
		assert.match(stderr, /rm t7 failed/);
	});

	void it("gives up without removing a terminal that does not finish by the deadline", () => {
		const { status, stderr, calls } = runReaper({ finishAfter: 1_000_000 }, 600);

		assert.equal(status, 1);
		assert.match(stderr, /did not finish within 600 ms/);
		assert.ok(calls.length > 1, "it kept looking until the deadline");
		assert.ok(!calls.includes("rm t7"));
	});

	void it("refuses to run without its four arguments", () => {
		const { status, stderr } = runReaper({ finishAfter: 1 }, 5000, ["herdr-core", "t7"]);

		assert.equal(status, 2);
		assert.match(stderr, /usage/);
	});
});
