import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeExecutable } from "./fixtures.ts";

// A herdr-core terminal shown in a Herdr app tab carries these labels (herdr-app AGENTS.md, "Every terminal is a core terminal").
export const HERDR_CORE_APP_LABELS = '{"herdr.space":"spa1","herdr.tab":"tb1","herdr.seen":"0","where":"~ / 1"}';

/** Fake herdr-core CLI: logs each call as one line of arguments and answers like hc 0.1.19 (errors as JSON on stderr). */
export function writeFakeHerdrCore(dir: string): string {
	const logFile = join(dir, "herdr-core.log");
	writeExecutable(
		dir,
		"herdr-core",
		`#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_HC_LOG"
case "$1" in
  get)
    printf '{"address":"%s","state":"live","labels":%s}\n' "$2" "$FAKE_HC_LABELS"
    ;;
  run)
    printf '%s\n' '{"address":"t7","agent":"zsh","name":null,"parent":"t1","state":"live","turn":0}'
    ;;
  send)
    if [ -n "$FAKE_HC_SEND_EXIT" ]; then
      printf '%s\n' '{"error":{"kind":"blocked","message":"send refused","hint":"x"}}' >&2
      exit "$FAKE_HC_SEND_EXIT"
    fi
    ;;
  keys|rm)
    ;;
  label)
    if [ -n "$FAKE_HC_LABEL_EXIT" ]; then
      printf '{"error":{"kind":"not_found","message":"no terminal %s","hint":"x"}}\n' "$2" >&2
      exit "$FAKE_HC_LABEL_EXIT"
    fi
    printf '{"address":"%s","state":"live","labels":{}}\n' "$2"
    ;;
  read)
    if [ -n "$FAKE_HC_READ_EXIT" ]; then
      printf '%s\n' '{"error":{"kind":"not_found","message":"no terminal t7","hint":"x"}}' >&2
      exit "$FAKE_HC_READ_EXIT"
    fi
    cat "$FAKE_HC_SCREEN"
    ;;
  kill)
    if [ -n "$FAKE_HC_KILL_EXIT" ]; then
      printf '{"error":{"kind":"%s","message":"kill refused","hint":"x"}}\n' "$FAKE_HC_KILL_KIND" >&2
      exit "$FAKE_HC_KILL_EXIT"
    fi
    ;;
  *)
    printf '%s\n' '{"error":{"kind":"usage","message":"unsupported fake herdr-core command","hint":"x"}}' >&2
    exit 2
    ;;
esac
`,
	);

	return logFile;
}

// Each other backend's runtime variable (src/mux/core.ts). A test run from inside a real multiplexer inherits them.
const OTHER_MUX_RUNTIME_ENV_KEYS = [
	"HERDR_PANE_ID",
	"HERDR_TAB_ID",
	"HERDR_WORKSPACE_ID",
	"CMUX_SOCKET_PATH",
	"CMUX_SURFACE_ID",
	"TMUX",
	"TMUX_PANE",
	"ZELLIJ",
	"ZELLIJ_SESSION_NAME",
	"WEZTERM_PANE",
	"WEZTERM_UNIX_SOCKET",
	"PI_SUBAGENT_MUX",
] as const;

/**
 * Make herdr-core the only reachable multiplexer: the fake in `dir` first on PATH, no user bin directories (a real
 * `herdr` or `herdr-core` there would open real panes), no other multiplexer variables, and caller terminal t1 shown
 * in no Herdr app tab. Returns the fake's call log.
 */
export function useOnlyFakeHerdrCore(dir: string): string {
	const logFile = writeFakeHerdrCore(dir);

	for (const key of OTHER_MUX_RUNTIME_ENV_KEYS) delete process.env[key];
	process.env.PATH = `${dir}:/usr/bin:/bin`;
	process.env.HC_TERMINAL_ID = "t1";
	process.env.FAKE_HC_LOG = logFile;
	process.env.FAKE_HC_LABELS = '{"where":"t1"}';

	return logFile;
}

/** The fake's calls, one argument line each, oldest first. */
export function herdrCoreCalls(logFile: string): string[] {
	return readFileSync(logFile, "utf8").trim().split("\n");
}
