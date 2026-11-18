import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeExecutable } from "./fixture-kit.ts";

// A herdr-core terminal shown in a Herdr app tab carries these labels (herdr-app AGENTS.md, "Every terminal is a core terminal").
export const HERDR_CORE_APP_LABELS = '{"herdr.space":"spa1","herdr.tab":"tb1","herdr.seen":"0","where":"~ / 1"}';

/**
 * Fake herdr-core CLI: logs each call as one line of arguments and answers like hc 0.1.19 (errors as JSON on stderr).
 * With FAKE_HC_TERMINALS set to a folder, `get <t>` prints `<folder>/<t>.json` (exit 3 when missing), `run`
 * allocates t7, t8, ... and records each child's labels and parent there, at hc's default 200x120 size, and
 * `ls --label <key>=<value>` lists the live terminals that carry that label, and finished ones too with `--all`. FAKE_HC_RUN_NAME_TAKEN makes the
 * first `run` fail with hc's `name_taken` error, FAKE_HC_RUN_DELAY (seconds) makes `run` answer that much later, and
 * FAKE_HC_SEND_RUNS runs a sent command before `send` answers. FAKE_HC_READ_EXIT makes every `read` fail with that exit
 * code (hc's not_found error on stderr), and FAKE_HC_READ_FAILURES=<n> makes the first n reads fail with exit 1 (a
 * read that hc could not serve, the terminal still there).
 */
export function writeFakeHerdrCore(dir: string): string {
	const logFile = join(dir, "herdr-core.log");
	writeExecutable(
		dir,
		"herdr-core",
		`#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_HC_LOG"
case "$1" in
  get)
    if [ -n "$FAKE_HC_TERMINALS" ]; then
      if [ ! -f "$FAKE_HC_TERMINALS/$2.json" ]; then
        printf '{"error":{"kind":"not_found","message":"no terminal %s","hint":"x"}}\n' "$2" >&2
        exit 3
      fi
      cat "$FAKE_HC_TERMINALS/$2.json"
      exit 0
    fi
    printf '{"address":"%s","state":"live","labels":%s}\n' "$2" "$FAKE_HC_LABELS"
    ;;
  run)
    if [ -n "$FAKE_HC_RUN_DELAY" ]; then sleep "$FAKE_HC_RUN_DELAY"; fi
    if [ -n "$FAKE_HC_RUN_NAME_TAKEN" ] && [ ! -f "$FAKE_HC_LOG.name-taken" ]; then
      : > "$FAKE_HC_LOG.name-taken"
      printf '%s\n' '{"error":{"kind":"name_taken","message":"name taken","hint":"x"}}' >&2
      exit 1
    fi
    if [ -z "$FAKE_HC_TERMINALS" ]; then
      printf '%s\n' '{"address":"t7","agent":"zsh","name":null,"parent":"t1","state":"live","turn":0}'
      exit 0
    fi
    next=$(cat "$FAKE_HC_TERMINALS/next" 2>/dev/null || echo 7)
    address="t$next"
    echo $((next + 1)) > "$FAKE_HC_TERMINALS/next"
    labels=""
    parent=""
    shift
    while [ $# -gt 0 ]; do
      case "$1" in
        --label) labels="$labels\\"\${2%%=*}\\":\\"\${2#*=}\\","; shift 2 ;;
        --parent) parent="$2"; shift 2 ;;
        --) break ;;
        *) shift ;;
      esac
    done
    printf '{"address":"%s","state":"live","parent":"%s","labels":{%s},"cols":200,"rows":120}\n' "$address" "$parent" "\${labels%,}" > "$FAKE_HC_TERMINALS/$address.json"
    printf '{"address":"%s","agent":"zsh","parent":"%s","state":"live","turn":0}\n' "$address" "$parent"
    ;;
  send)
    # The text arrives and runs, then the call still reports a failure (a send that timed out after delivery).
    if [ -n "$FAKE_HC_SEND_RUNS" ]; then sh -c "$3" >/dev/null 2>&1; fi
    if [ -n "$FAKE_HC_SEND_EXIT" ]; then
      printf '%s\n' '{"error":{"kind":"blocked","message":"send refused","hint":"x"}}' >&2
      exit "$FAKE_HC_SEND_EXIT"
    fi
    ;;
  ls)
    label=""
    all=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --label) label="$2"; shift 2 ;;
        --all) all=1; shift ;;
        *) shift ;;
      esac
    done
    found=""
    for file in "$FAKE_HC_TERMINALS"/t*.json; do
      [ -f "$file" ] || continue
      state=live
      grep -q '"state":"finished"' "$file" && state=finished
      [ "$state" = finished ] && [ -z "$all" ] && continue
      grep -q '"'"\${label%%=*}"'":"'"\${label#*=}"'"' "$file" || continue
      found="$found$(printf '{"address":"%s","state":"%s"},' "$(basename "$file" .json)" "$state")"
    done
    printf '{"terminals":[%s]}\n' "\${found%,}"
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
    if [ -n "$FAKE_HC_READ_FAILURES" ]; then
      failed=$(cat "$FAKE_HC_LOG.read-failures" 2>/dev/null || echo 0)
      if [ "$failed" -lt "$FAKE_HC_READ_FAILURES" ]; then
        echo $((failed + 1)) > "$FAKE_HC_LOG.read-failures"
        printf '%s\n' '{"error":{"kind":"internal","message":"read failed","hint":"x"}}' >&2
        exit 1
      fi
    fi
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

/**
 * Use the fake herdr-core: the fake in `dir` first on PATH, no user bin directories (a real `herdr-core` there would
 * open real terminals), and caller terminal t1 shown in no Herdr app tab. Returns the fake's call log.
 */
export function useOnlyFakeHerdrCore(dir: string): string {
	const logFile = writeFakeHerdrCore(dir);

	process.env.PATH = `${dir}:/usr/bin:/bin`;
	process.env.HC_TERMINAL_ID = "t1";
	process.env.FAKE_HC_LOG = logFile;
	process.env.FAKE_HC_LABELS = '{"where":"t1"}';

	return logFile;
}

/**
 * Fake herdr-app CLI: logs each call, answers `ls` with one space whose tabs are every `herdr.tab` the FAKE_HC_TERMINALS
 * terminals carry (the app shows a labeled terminal's tab), and answers `do` with `{"ok":true}`.
 */
export function writeFakeHerdrApp(dir: string): string {
	const logFile = join(dir, "herdr-app.log");
	writeExecutable(
		dir,
		"herdr-app",
		`#!/bin/sh
printf '%s\n' "$*" >> "${logFile}"
if [ "$1" = "ls" ]; then
  tabs=$(cat "$FAKE_HC_TERMINALS"/t*.json 2>/dev/null | grep -o '"herdr.tab":"[^"]*"' | cut -d'"' -f4 | sed 's/.*/{"id":"&"},/' | tr -d '\\n')
  printf '{"spaces":[{"id":"spa1","tabs":[%s]}],"recent":[]}\\n' "\${tabs%,}"
  exit 0
fi
printf '%s\n' '{"ok":true}'
`,
	);

	return logFile;
}

/**
 * A fake herdr-core that runs what \`run\` asks for, as hc does: the argv starts in its own process group (the
 * terminal's session), with the core's environment plus HC_TERMINAL_ID, and its output goes to the terminal. \`get\`
 * reports the program's pid and, once it ended, its exit code; \`read\` prints the output; \`rm\` removes a finished
 * terminal. A shell wrapper leads the group so the fake can record the exit code. Calls are logged like the other fake.
 * FAKE_HC_CORE_ENV (JSON) adds values to the core's environment, FAKE_HC_GET_NO_PID drops the pid from `get`,
 * FAKE_HC_GET_DELAY_MS makes `get` answer that much later, and FAKE_HC_KILL_FAIL makes `kill` fail.
 */
function writeExecutingFakeHerdrCore(dir: string, terminals: string): string {
	const logFile = join(dir, "herdr-core.log");
	writeExecutable(
		dir,
		"herdr-core",
		`#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync, openSync } = require("node:fs");
const { spawn } = require("node:child_process");
const { join } = require("node:path");
const folder = ${JSON.stringify(terminals)};
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, args.join(" ") + "\\n");
const fail = (code, kind, message) => { process.stderr.write(JSON.stringify({ error: { kind, message, hint: "x" } }) + "\\n"); process.exit(code); };
const file = (t, ext) => join(folder, t + ext);
const facts = (t) => {
  if (!existsSync(file(t, ".json"))) fail(3, "not_found", "no terminal " + t);
  const record = JSON.parse(readFileSync(file(t, ".json"), "utf8"));
  if (existsSync(file(t, ".exit"))) {
    const [code, signal] = readFileSync(file(t, ".exit"), "utf8").replace(/\\s+$/, "").split(" ");
    return { ...record, state: "finished", exit_code: code === "" ? null : Number(code), signal: signal ? Number(signal) : null };
  }
  return { ...record, state: "live", exit_code: null, signal: null };
};
const [command, ...rest] = args;
if (command === "run") {
  const next = existsSync(join(folder, "next")) ? Number(readFileSync(join(folder, "next"), "utf8")) : 7;
  writeFileSync(join(folder, "next"), String(next + 1));
  const address = "t" + next;
  let parent = null, cwd = process.cwd();
  const labels = {};
  let index = 0;
  for (; index < rest.length && rest[index] !== "--"; index++) {
    if (rest[index] === "--parent") parent = rest[++index];
    else if (rest[index] === "--cwd") cwd = rest[++index];
    else if (rest[index] === "--label") { const [k, v] = rest[++index].split("="); labels[k] = v; }
    else if (rest[index] === "--name") index++;
  }
  const argv = rest.slice(index + 1);
  const out = openSync(file(address, ".out"), "a");
  // The wrapper records how the program ended: its exit code, or 128 plus the signal number. It catches the signals
  // a group kill sends (a no-op trap, which the program does not inherit) so it outlives them to record the end.
  const script = 'trap ":" TERM HUP INT; "$@"; code=$?; if [ $code -gt 128 ]; then echo " $((code - 128))" > "$0"; else echo "$code" > "$0"; fi';
  const core = JSON.parse(process.env.FAKE_HC_CORE_ENV || "{}");
  const env = { ...core, PATH: process.env.PATH, HOME: process.env.HOME, HC_TERMINAL_ID: address, TERM: "xterm-256color", TERM_PROGRAM: "ghostty" };
  const child = spawn("/bin/sh", ["-c", script, file(address, ".exit"), ...argv], { cwd, env, detached: true, stdio: ["ignore", out, out] });
  writeFileSync(file(address, ".json"), JSON.stringify({ address, parent, labels, pid: child.pid, cols: 200, rows: 120 }));
  child.unref();
  process.stdout.write(JSON.stringify({ address, parent, state: "live", turn: 0 }) + "\\n");
} else if (command === "get") {
  if (process.env.FAKE_HC_GET_DELAY_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_HC_GET_DELAY_MS));
  const record = facts(rest[0]);
  if (process.env.FAKE_HC_GET_NO_PID) delete record.pid;
  process.stdout.write(JSON.stringify(record) + "\\n");
} else if (command === "read") {
  facts(rest[0]);
  process.stdout.write(existsSync(file(rest[0], ".out")) ? readFileSync(file(rest[0], ".out"), "utf8") : "");
} else if (command === "rm") {
  if (facts(rest[0]).state !== "finished") fail(11, "live", "terminal " + rest[0] + " is still running");
  rmSync(file(rest[0], ".json"));
} else if (command === "kill") {
  if (process.env.FAKE_HC_KILL_FAIL) fail(1, "internal", "kill refused");
  const record = facts(rest[0]);
  if (record.state === "live") process.kill(-record.pid, "SIGHUP");
} else {
  fail(2, "usage", "unsupported fake herdr-core command");
}
`,
	);

	return logFile;
}

/** useOnlyFakeHerdrCore with the executing fake: the same caller terminal t1 and environment, programs really run. */
export function useOnlyExecutingFakeHerdrCore(dir: string, terminals: string): string {
	useOnlyFakeHerdrCore(dir);

	return writeExecutingFakeHerdrCore(dir, terminals);
}

/** The shell command sent to terminal t7, read from the staged script that the first `send t7` call names. */
export function sentHerdrCoreCommand(logFile: string): string {
	const send = herdrCoreCalls(logFile).find((line) => line.startsWith("send t7 "));
	const script = send?.match(/^send t7 '([^']+)'/)?.[1];

	if (!script) throw new Error(`Expected a staged script sent to t7: ${herdrCoreCalls(logFile).join("\n")}`);

	return readFileSync(script, "utf8").split("\n").slice(1).join("\n").trim();
}

/** The fake's calls, one argument line each, oldest first. */
export function herdrCoreCalls(logFile: string): string[] {
	return readFileSync(logFile, "utf8").trim().split("\n");
}
