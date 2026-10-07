import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
	createZellijCommandSurface,
	createZellijSurface,
	resetZellijPlacementStateForTests,
	type ZellijPaneSnapshot,
	type ZellijPlacementContext,
} from "../../src/mux/zellij-placement.ts";

const ORIGINAL_PATH = process.env.PATH;

const trackedEnv = [
	"FAKE_ZELLIJ_CLIENTS",
	"FAKE_ZELLIJ_CLOSE_TAB_FAILS",
	"FAKE_ZELLIJ_COUNTER",
	"FAKE_ZELLIJ_FOCUS",
	"FAKE_ZELLIJ_FOCUS_ERR",
	"FAKE_ZELLIJ_LOG",
	"FAKE_ZELLIJ_NEW_PANE_OUT",
	"FAKE_ZELLIJ_NEW_TAB_OUT",
	"FAKE_ZELLIJ_PANES",
	"FAKE_ZELLIJ_NEW_TAB_PANES",
	"FAKE_ZELLIJ_PANES_FAILS",
	"FAKE_ZELLIJ_PANES_LIVE",
	"FAKE_ZELLIJ_PANES_RAW",
	"PATH",
	"PI_SUBAGENT_MUX",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_SUBAGENT_SESSION",
	"PI_SUBAGENT_ZELLIJ_PLACEMENT",
	"ZELLIJ_PANE_ID",
	"ZELLIJ_SESSION_NAME",
] as const;

const originalEnv: Partial<Record<(typeof trackedEnv)[number], string>> = {};

for (const key of trackedEnv) originalEnv[key] = process.env[key];

function restoreEnv(): void {
	for (const key of trackedEnv) {
		const value = originalEnv[key];

		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

function terminalPane(id: number, overrides: Partial<ZellijPaneSnapshot> = {}): ZellijPaneSnapshot {
	return {
		id,
		is_plugin: false,
		is_floating: false,
		is_selectable: true,
		exited: false,
		pane_rows: 30,
		pane_columns: 120,
		tab_id: 1,
		tab_position: 0,
		...overrides,
	};
}

function writePanes(path: string, panes: ZellijPaneSnapshot[]): void {
	writeFileSync(path, JSON.stringify(panes));
}

function surfaceLockPath(sessionName: string): string {
	const slug = sessionName.replace(/[^A-Za-z0-9_.-]/g, "_");

	return join(tmpdir(), `pi-zellij-surface-${slug}.lock`);
}

void describe("zellij placement recovery", () => {
	let dir: string;
	let focusFile: string;
	let logFile: string;
	let panesFile: string;
	let counterFile: string;
	let sessionName: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-zellij-recovery-test-"));
		focusFile = join(dir, "focus.txt");
		logFile = join(dir, "zellij.log");
		panesFile = join(dir, "panes.json");
		counterFile = join(dir, "counter");
		writeFileSync(counterFile, "29");
		writeFileSync(focusFile, "terminal_10");
		writeFileSync(logFile, "");
		writePanes(panesFile, [terminalPane(10)]);
		const newTabPanesFile = join(dir, "new-tab-panes.json");
		writePanes(newTabPanesFile, [terminalPane(40, { tab_id: 2, tab_position: 1 })]);
		process.env.FAKE_ZELLIJ_NEW_TAB_PANES = newTabPanesFile;
		writeFileSync(
			join(dir, "zellij"),
			`#!/bin/sh
printf '%s\\n' "$* [pane=$ZELLIJ_PANE_ID]" >> "$FAKE_ZELLIJ_LOG"
if [ "$1" = "list-sessions" ]; then
  printf 'stale [Created 1m ago] (EXITED - attach to resurrect)\n%s [Created 1s ago]\n' "$ZELLIJ_SESSION_NAME"
  exit 0
fi
if [ "$1" = "--session" ] && [ "$2" = "stale" ]; then exit 9; fi
if [ "$1" = "--session" ]; then shift 2; fi
[ "$1" = "action" ] || exit 0
action="$2"
if [ "$action" = "list-panes" ]; then
  case "$*" in
    *--all*)
      cat "$FAKE_ZELLIJ_PANES"
      exit 0
      ;;
  esac
  if [ "\${FAKE_ZELLIJ_PANES_RAW+set}" = "set" ]; then printf '%s' "$FAKE_ZELLIJ_PANES_RAW"; exit 0; fi
  fails=0
  [ -f "$FAKE_ZELLIJ_PANES_FAILS" ] && fails="$(cat "$FAKE_ZELLIJ_PANES_FAILS")"
  if [ "$fails" -gt 0 ]; then
    printf '%s' "$(( fails - 1 ))" > "$FAKE_ZELLIJ_PANES_FAILS"
    exit 1
  fi
  if [ -f "$FAKE_ZELLIJ_PANES_LIVE" ]; then cat "$FAKE_ZELLIJ_PANES_LIVE"; else cat "$FAKE_ZELLIJ_PANES"; fi
elif [ "$action" = "list-clients" ]; then
  if [ -f "$FAKE_ZELLIJ_CLIENTS" ]; then
    cat "$FAKE_ZELLIJ_CLIENTS"
    printf 'CLIENT_ID ZELLIJ_PANE_ID RUNNING_COMMAND\\n1         terminal_20     shell\\n' > "$FAKE_ZELLIJ_CLIENTS"
  else
    printf 'CLIENT_ID ZELLIJ_PANE_ID RUNNING_COMMAND\\n1         %s     shell\\n' "$(cat "$FAKE_ZELLIJ_FOCUS")"
  fi
elif [ "$action" = "focus-pane-id" ]; then
  if [ -f "$FAKE_ZELLIJ_FOCUS_ERR" ]; then
    cat "$FAKE_ZELLIJ_FOCUS_ERR" >&2
    exit 1
  fi
  printf '%s' "$3" > "$FAKE_ZELLIJ_FOCUS"
elif [ "$action" = "close-tab" ]; then
  if [ -f "$FAKE_ZELLIJ_CLOSE_TAB_FAILS" ]; then exit 9; fi
  exit 0
elif [ "$action" = "new-tab" ]; then
  cp "$FAKE_ZELLIJ_NEW_TAB_PANES" "$FAKE_ZELLIJ_PANES"
  if [ -f "$FAKE_ZELLIJ_NEW_TAB_OUT" ]; then cat "$FAKE_ZELLIJ_NEW_TAB_OUT"; else printf '2\n'; fi
elif [ "$action" = "new-pane" ]; then
  if [ -f "$FAKE_ZELLIJ_NEW_PANE_OUT" ]; then cat "$FAKE_ZELLIJ_NEW_PANE_OUT"; exit 0; fi
  next=$(( $(cat "$FAKE_ZELLIJ_COUNTER") + 1 ))
  printf '%s' "$next" > "$FAKE_ZELLIJ_COUNTER"
  P="$FAKE_ZELLIJ_PANES"; [ -f "$FAKE_ZELLIJ_PANES_LIVE" ] && P="$FAKE_ZELLIJ_PANES_LIVE"
  node -e 'const fs=require("fs"); const [path,id,args]=process.argv.slice(1); const panes=JSON.parse(fs.readFileSync(path,"utf8")); panes.push({id:Number(id),is_plugin:false,is_floating:args.includes("--floating"),is_selectable:true,exited:false,pane_rows:30,pane_columns:120,tab_id:1,tab_position:0}); fs.writeFileSync(path,JSON.stringify(panes));' "$P" "$next" "$*"
  printf 'terminal_%s\\n' "$next"
fi
`,
		);
		chmodSync(join(dir, "zellij"), 0o755);

		process.env.PATH = `${dir}:${ORIGINAL_PATH}`;
		process.env.PI_SUBAGENT_MUX = "zellij";
		process.env.ZELLIJ_SESSION_NAME = `recovery-${dir.split("-").at(-1) ?? dir}`;
		process.env.ZELLIJ_PANE_ID = "10";
		process.env.FAKE_ZELLIJ_LOG = logFile;
		process.env.FAKE_ZELLIJ_FOCUS = focusFile;
		process.env.FAKE_ZELLIJ_PANES = panesFile;
		process.env.FAKE_ZELLIJ_COUNTER = counterFile;
		resetZellijPlacementStateForTests();
		delete process.env.FAKE_ZELLIJ_PANES_FAILS;
		delete process.env.FAKE_ZELLIJ_PANES_RAW;
		delete process.env.FAKE_ZELLIJ_PANES_LIVE;
		delete process.env.FAKE_ZELLIJ_FOCUS_ERR;
		delete process.env.FAKE_ZELLIJ_NEW_TAB_OUT;
		delete process.env.FAKE_ZELLIJ_NEW_PANE_OUT;
		delete process.env.FAKE_ZELLIJ_CLOSE_TAB_FAILS;
		delete process.env.FAKE_ZELLIJ_CLIENTS;
		sessionName = process.env.ZELLIJ_SESSION_NAME;
	});

	afterEach(() => {
		restoreEnv();
		resetZellijPlacementStateForTests();
		rmSync(dir, { recursive: true, force: true });
	});

	void it("recovers when list-panes fails transiently, then reads a usable snapshot", async () => {
		writeFileSync(join(dir, "panes-fails"), "1");
		process.env.FAKE_ZELLIJ_PANES_FAILS = join(dir, "panes-fails");

		const surface = await createZellijSurface("recover");

		assert.equal(surface, "pane:30");
	});

	void it("gives up with the underlying error after repeated list-panes failures", async () => {
		writeFileSync(join(dir, "panes-fails"), "99");
		process.env.FAKE_ZELLIJ_PANES_FAILS = join(dir, "panes-fails");

		await assert.rejects(createZellijSurface("recover"), /zellij/);
	});

	for (const [label, raw, expected] of [
		["empty", "", /Unexpected zellij list-panes output: empty/],
		["not-an-array", "{}", /Unexpected zellij list-panes output: not an array/],
	] as const) {
		void it(`rejects ${label} list-panes output honestly`, async () => {
			process.env.FAKE_ZELLIJ_PANES_RAW = raw;

			await assert.rejects(createZellijSurface("recover"), expected);
		});
	}

	void it("breaks a stale surface lock and still creates the surface", async () => {
		const lockPath = surfaceLockPath(sessionName);

		mkdirSync(lockPath, { recursive: true });
		const stale = new Date(Date.now() - 40000);

		utimesSync(lockPath, stale, stale);

		const surface = await createZellijSurface("recover");

		assert.equal(surface, "pane:30");
		assert.equal(existsSync(lockPath), false);
	});

	void it("recovers when a stale lock cannot be removed until its permissions are repaired", async () => {
		const lockPath = surfaceLockPath(sessionName);

		mkdirSync(lockPath, { recursive: true });
		writeFileSync(join(lockPath, "owner"), `${process.pid}\n`);
		const stale = new Date(Date.now() - 40000);

		utimesSync(lockPath, stale, stale);
		chmodSync(lockPath, 0o500);

		const repair = setTimeout(() => {
			try {
				chmodSync(lockPath, 0o700);
			} catch {
				// the launch may already have removed the lock through a repaired parent
			}
		}, 300);

		try {
			const surface = await createZellijSurface("recover");

			assert.equal(surface, "pane:30");
		} finally {
			clearTimeout(repair);

			if (existsSync(lockPath)) chmodSync(lockPath, 0o700);
		}
	});

	void it("resolves the placement context from env vars and falls back to the parent session", async () => {
		process.env.PI_SUBAGENT_SESSION = "session-a";
		process.env.PI_SUBAGENT_ZELLIJ_PLACEMENT = "floating";

		assert.equal(await createZellijSurface("env-first"), "pane:30");

		delete process.env.PI_SUBAGENT_SESSION;
		delete process.env.PI_SUBAGENT_ZELLIJ_PLACEMENT;
		process.env.PI_SUBAGENT_PARENT_SESSION = "session-b";
		process.env.PI_SUBAGENT_ZELLIJ_PLACEMENT = "tab-stack";

		assert.equal(await createZellijSurface("env-second"), "pane:40");
		assert.match(readLog(), /new-tab --name env-second/);
	});

	void it("tolerates already-focused focus errors and bounds the refocus loop", async () => {
		writeFileSync(join(dir, "focus-err"), "pane terminal_10 is already focused");
		process.env.FAKE_ZELLIJ_FOCUS_ERR = join(dir, "focus-err");
		// The first client read (the single-client guard) still sees the caller's pane;
		// every later read sees a different client, so the refocus loop never settles.
		writeFileSync(join(dir, "clients"), "CLIENT_ID ZELLIJ_PANE_ID RUNNING_COMMAND\n1         terminal_10     shell\n");
		process.env.FAKE_ZELLIJ_CLIENTS = join(dir, "clients");

		assert.equal(await createZellijSurface("focused-ok"), "pane:30");

		// One focus attempt before the split plus the bounded 4-attempt refocus loop:
		// a mutant that removes the bound (or never retries) changes this count.
		assert.equal((readLog().match(/focus-pane-id/g) ?? []).length, 5);
	});

	void it("propagates unexpected focus failures before splitting", async () => {
		writeFileSync(join(dir, "focus-err"), "connection refused: fake zellij down");
		process.env.FAKE_ZELLIJ_FOCUS_ERR = join(dir, "focus-err");

		await assert.rejects(createZellijSurface("focus-down"), /connection refused: fake zellij down/);
	});

	void it("rejects a non-integer new-tab id without touching the new tab", async () => {
		process.env.PI_SUBAGENT_ZELLIJ_PLACEMENT = "tab-stack";
		writeFileSync(join(dir, "new-tab-out"), "nope\n");
		process.env.FAKE_ZELLIJ_NEW_TAB_OUT = join(dir, "new-tab-out");

		await assert.rejects(createZellijSurface("bad-tab"), /Unexpected zellij tab id from new-tab: nope/);
		assert.match(readLog(), /new-tab --name bad-tab/);
		assert.doesNotMatch(readLog(), /close-tab/);
	});

	void it("closes a half-created tab when population fails, restores focus, and rethrows", async () => {
		process.env.PI_SUBAGENT_ZELLIJ_PLACEMENT = "tab-stack";
		// new-tab copies this snapshot in, so tab 2 has no usable initial pane afterwards.
		writeFileSync(join(dir, "empty-new-tab-panes"), JSON.stringify([terminalPane(10)]));
		process.env.FAKE_ZELLIJ_NEW_TAB_PANES = join(dir, "empty-new-tab-panes");

		await assert.rejects(createZellijSurface("orphan-tab"), /Could not find initial pane for zellij tab 2/);
		assert.match(readLog(), /close-tab --tab-id 2/);
	});

	void it("swallows close-tab failures during half-created-tab cleanup", async () => {
		process.env.PI_SUBAGENT_ZELLIJ_PLACEMENT = "tab-stack";
		writeFileSync(join(dir, "empty-new-tab-panes"), JSON.stringify([terminalPane(10)]));
		process.env.FAKE_ZELLIJ_NEW_TAB_PANES = join(dir, "empty-new-tab-panes");
		writeFileSync(join(dir, "close-tab-fails"), "1");
		process.env.FAKE_ZELLIJ_CLOSE_TAB_FAILS = join(dir, "close-tab-fails");

		// The cleanup failure must not mask the population error that caused it.
		await assert.rejects(createZellijSurface("orphan-tab"), /Could not find initial pane for zellij tab 2/);
		assert.match(readLog(), /close-tab --tab-id 2/);
	});

	void it("rejects a non-numeric new-pane id honestly", async () => {
		writeFileSync(join(dir, "new-pane-out"), "oops\n");
		process.env.FAKE_ZELLIJ_NEW_PANE_OUT = join(dir, "new-pane-out");

		await assert.rejects(
			createZellijSurface("bad-pane"),
			/Unexpected zellij pane id from new-pane --direction right: oops/,
		);
	});

	void it("returns focus to the client after the first refocus attempt when the client already sits on the surface", async () => {
		await createZellijSurface("count");

		// One focus before the split and one refocus pass: the client list confirms
		// the surface on the first attempt, so the loop must return immediately.
		assert.equal((readLog().match(/focus-pane-id/g) ?? []).length, 2);
	});

	void it("returns to the original pane's own tab position, not another pane's", async () => {
		writeFileSync(focusFile, "terminal_11");
		process.env.ZELLIJ_PANE_ID = "11";
		writeFileSync(counterFile, "39");
		writePanes(panesFile, [terminalPane(30, { tab_position: 0 }), terminalPane(11, { tab_position: 1 })]);

		assert.equal(await createZellijSurface("own-tab"), "pane:40");

		const log = readLog();
		assert.match(log, /go-to-tab 2/);
		assert.doesNotMatch(log, /go-to-tab 1/);
	});

	void it("stacks a sibling on the recorded owned pane even when no other pane is live", async () => {
		process.env.PI_SUBAGENT_ZELLIJ_PLACEMENT = "right-stack";
		const context: ZellijPlacementContext = { groupKey: "grp", parentPaneId: 10, policy: "right-stack" };

		assert.equal(await createZellijSurface("first", context), "pane:30");

		// Only the recorded owned pane is live: the live-owned filter must keep it,
		// so the sibling stacks onto it instead of falling back to a fresh split.
		const liveFile = join(dir, "panes-live.json");
		writePanes(liveFile, [terminalPane(30)]);
		process.env.FAKE_ZELLIJ_PANES_LIVE = liveFile;
		writeFileSync(logFile, "");

		assert.equal(await createZellijSurface("second", context), "pane:31");
		// The original client pane (10) is absent from the live panes at restore
		// time, so the restore must not navigate tabs at all.
		assert.doesNotMatch(readLog(), /go-to-tab/);
		assert.match(readLog(), /new-pane --stacked/);
		delete process.env.FAKE_ZELLIJ_PANES_LIVE;
	});

	void it("honors positive-integer placement minimums and falls back otherwise", async () => {
		process.env.PI_SUBAGENT_ZELLIJ_PLACEMENT = "down-stack";

		// PI_SUBAGENT_ZELLIJ_MIN_ROWS=0 is not a positive integer, so the documented
		// fallback (rows >= 10) applies and a 90x18 parent is too small to split down.
		writePanes(panesFile, [terminalPane(10, { pane_columns: 90, pane_rows: 18 })]);
		process.env.PI_SUBAGENT_ZELLIJ_MIN_ROWS = "0";
		await createZellijSurface("env-zero");
		assert.doesNotMatch(readLog(), /new-pane --direction down/);

		// MIN_ROWS=1 is honored: the same parent now splits down.
		resetZellijPlacementStateForTests();
		writeFileSync(logFile, "");
		writePanes(panesFile, [terminalPane(10, { pane_columns: 90, pane_rows: 18 })]);
		process.env.PI_SUBAGENT_ZELLIJ_MIN_ROWS = "1";
		await createZellijSurface("env-one");
		assert.match(readLog(), /new-pane --direction down/);

		// A non-numeric value falls back as well: with the 120x30 default parent the
		// fallback minimums split down, and NaN-poisoned minimums must not change that.
		resetZellijPlacementStateForTests();
		writeFileSync(logFile, "");
		process.env.PI_SUBAGENT_ZELLIJ_MIN_ROWS = "abc";
		writePanes(panesFile, [terminalPane(10)]);
		await createZellijSurface("env-garbage");
		assert.match(readLog(), /new-pane --direction down/);
		delete process.env.PI_SUBAGENT_ZELLIJ_MIN_ROWS;
	});

	void it("restores focus using the original pane's recorded tab position in tab placement", async () => {
		process.env.PI_SUBAGENT_ZELLIJ_PLACEMENT = "tab-stack";
		writePanes(panesFile, [terminalPane(45, { tab_position: 0 }), terminalPane(10, { tab_position: 1 })]);

		assert.equal(await createZellijSurface("tab-pos"), "pane:40");

		const log = readLog();
		assert.match(log, /go-to-tab 2/);
		assert.doesNotMatch(log, /go-to-tab 1/);
	});

	void it("does not navigate tabs when the original pane has no known position", async () => {
		writeFileSync(focusFile, "terminal_11");
		process.env.ZELLIJ_PANE_ID = "11";
		writeFileSync(counterFile, "39");
		// Session resolution (list-panes --all) sees pane 11, but the runtime pane
		// reads served afterwards do not, so the original surface has no tab position.
		writePanes(panesFile, [terminalPane(30), terminalPane(11)]);
		const liveFile = join(dir, "panes-live.json");
		writePanes(liveFile, [terminalPane(30)]);
		process.env.FAKE_ZELLIJ_PANES_LIVE = liveFile;
		process.env.PI_SUBAGENT_ZELLIJ_PLACEMENT = "floating";

		assert.equal(await createZellijSurface("no-pos"), "pane:40");
		assert.doesNotMatch(readLog(), /go-to-tab/);
	});

	void it("times out when a fresh (non-stale) surface lock is held by someone else", async () => {
		const lockPath = surfaceLockPath(sessionName);

		mkdirSync(lockPath, { recursive: true });
		writeFileSync(join(lockPath, "owner"), "999\n");

		await assert.rejects(createZellijSurface("locked"), /Timed out waiting for zellij surface lock/);
	});

	void it("propagates lock acquisition errors that are not lock conflicts", async () => {
		const missing = join(dir, "no-such-tmpdir");
		const originalTmpdir = process.env.TMPDIR;
		process.env.TMPDIR = missing;

		try {
			await assert.rejects(createZellijSurface("broken-tmp"), /ENOENT/);
			assert.doesNotMatch(String((await createZellijSurface("broken-tmp").catch((e) => e)).message ?? ""), /Timed out/);
		} finally {
			if (originalTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = originalTmpdir;
		}
	});

	void it("still recovers when the first two list-panes attempts fail, and stops after three", async () => {
		writeFileSync(join(dir, "panes-fails"), "2");
		process.env.FAKE_ZELLIJ_PANES_FAILS = join(dir, "panes-fails");

		assert.equal(await createZellijSurface("two-fails"), "pane:30");

		writeFileSync(join(dir, "panes-fails"), "3");
		await assert.rejects(createZellijSurface("three-fails"), /zellij/);
	});

	void it("tolerates repeated placement-state resets", () => {
		resetZellijPlacementStateForTests();

		assert.doesNotThrow(() => {
			resetZellijPlacementStateForTests();
		});
	});

	void it("stacks later siblings on the live owned pane recorded in placement state", async () => {
		const context = { groupKey: "anchor-g", parentPaneId: 10, policy: "right-stack" as const };

		assert.equal(await createZellijSurface("a", context), "pane:30");
		writePanes(panesFile, [terminalPane(10), terminalPane(30, { exited: true })]);
		assert.equal(await createZellijSurface("b", context), "pane:31");
		writePanes(panesFile, [terminalPane(10), terminalPane(30), terminalPane(31)]);

		assert.equal(await createZellijSurface("c", context), "pane:32");

		// The third sibling must stack on the recorded live anchor (31), not on the
		// pane the exited anchor's id was recycled onto.
		assert.match(readLog(), /new-pane --stacked --near-current-pane.*pane=31/);
		assert.doesNotMatch(readLog(), /new-pane --stacked --near-current-pane.*pane=30\n/);
	});

	void it("does not wait for a liveness report when a command surface split is requested", async () => {
		writeFileSync(join(dir, "new-pane-out"), "terminal_50\n");
		process.env.FAKE_ZELLIJ_NEW_PANE_OUT = join(dir, "new-pane-out");
		const context = { groupKey: "cmd-split", parentPaneId: 10, policy: "right-stack" as const };

		assert.equal(
			await createZellijCommandSurface("cmd", { sessionName, parentPaneId: 10 }, ["/bin/sh", "-c", "pi"], context),
			"pane:50",
		);
	});

	void it("rejects a stacked non-command surface whose pane never becomes live", async () => {
		const context = { groupKey: "stack-dead", parentPaneId: 10, policy: "right-stack" as const };
		await createZellijSurface("s1", context);
		writePanes(panesFile, [terminalPane(10), terminalPane(30)]);
		writeFileSync(join(dir, "new-pane-out"), "terminal_51\n");
		process.env.FAKE_ZELLIJ_NEW_PANE_OUT = join(dir, "new-pane-out");

		await assert.rejects(createZellijSurface("s2", context), /never became live/);
	});

	void it("does not wait for a liveness report when a stacked command surface is requested", async () => {
		const context = { groupKey: "stack-cmd", parentPaneId: 10, policy: "right-stack" as const };
		await createZellijSurface("s1", context);
		writePanes(panesFile, [terminalPane(10), terminalPane(30)]);
		writeFileSync(join(dir, "new-pane-out"), "terminal_52\n");
		process.env.FAKE_ZELLIJ_NEW_PANE_OUT = join(dir, "new-pane-out");

		assert.equal(
			await createZellijCommandSurface("s2", { sessionName, parentPaneId: 10 }, ["/bin/sh", "-c", "pi"], context),
			"pane:52",
		);
	});

	void it("rejects a floating non-command surface whose pane never becomes live", async () => {
		writeFileSync(join(dir, "new-pane-out"), "terminal_53\n");
		process.env.FAKE_ZELLIJ_NEW_PANE_OUT = join(dir, "new-pane-out");
		const context = { groupKey: "float-dead", parentPaneId: 10, policy: "floating" as const };

		await assert.rejects(createZellijSurface("f1", context), /never became live/);
	});

	void it("does not wait for a liveness report when a floating command surface is requested", async () => {
		writeFileSync(join(dir, "new-pane-out"), "terminal_54\n");
		process.env.FAKE_ZELLIJ_NEW_PANE_OUT = join(dir, "new-pane-out");
		const context = { groupKey: "float-cmd", parentPaneId: 10, policy: "floating" as const };

		assert.equal(
			await createZellijCommandSurface("f2", { sessionName, parentPaneId: 10 }, ["/bin/sh", "-c", "pi"], context),
			"pane:54",
		);
	});

	function readLog(): string {
		return readFileSync(logFile, "utf8");
	}
});
