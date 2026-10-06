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
	createZellijSurface,
	resetZellijPlacementStateForTests,
	type ZellijPaneSnapshot,
} from "../../src/mux/zellij-placement.ts";

const ORIGINAL_PATH = process.env.PATH;

const trackedEnv = [
	"FAKE_ZELLIJ_COUNTER",
	"FAKE_ZELLIJ_FOCUS",
	"FAKE_ZELLIJ_LOG",
	"FAKE_ZELLIJ_PANES",
	"FAKE_ZELLIJ_NEW_TAB_PANES",
	"FAKE_ZELLIJ_PANES_FAILS",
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
printf '%s\\n' "$*" >> "$FAKE_ZELLIJ_LOG"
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
  cat "$FAKE_ZELLIJ_PANES"
elif [ "$action" = "list-clients" ]; then
  printf 'CLIENT_ID ZELLIJ_PANE_ID RUNNING_COMMAND\\n1         %s     shell\\n' "$(cat "$FAKE_ZELLIJ_FOCUS")"
elif [ "$action" = "focus-pane-id" ]; then
  printf '%s' "$3" > "$FAKE_ZELLIJ_FOCUS"
elif [ "$action" = "new-tab" ]; then
  cp "$FAKE_ZELLIJ_NEW_TAB_PANES" "$FAKE_ZELLIJ_PANES"
  printf '2\n'
elif [ "$action" = "new-pane" ]; then
  next=$(( $(cat "$FAKE_ZELLIJ_COUNTER") + 1 ))
  printf '%s' "$next" > "$FAKE_ZELLIJ_COUNTER"
  node -e 'const fs=require("fs"); const [path,id,args]=process.argv.slice(1); const panes=JSON.parse(fs.readFileSync(path,"utf8")); panes.push({id:Number(id),is_plugin:false,is_floating:args.includes("--floating"),is_selectable:true,exited:false,pane_rows:30,pane_columns:120,tab_id:1,tab_position:0}); fs.writeFileSync(path,JSON.stringify(panes));' "$FAKE_ZELLIJ_PANES" "$next" "$*"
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

	function readLog(): string {
		return readFileSync(logFile, "utf8");
	}
});
