/**
 * Drives the running Herdr app and herdr-core for live scripts (README "herdr-core children").
 *
 * `withHerdrAppSpace` opens a test space in the Herdr app window, hands the scenario a space handle, and in every case
 * (success, throw, SIGINT, SIGTERM, SIGHUP, an uncaught exception or unhandled rejection) kills and removes every
 * terminal below the terminals it opened, closes the space, restores the window's focus, releases the live window lock,
 * and fails when anything it created is still listed. After a SIGHUP or a crash the process still ends as it would
 * have: killed by SIGHUP, or with Node's uncaught-error exit. Signals go through `registerSignalCleanup` of
 * `live-test-teardown.mjs`, so one signal runs the space cleanup and an older root teardown once each, newest first.
 *
 * `space.startPi(ctx, options)` types this checkout's Pi into a shell terminal of the space, because `hc run` passes no
 * caller environment: the typed command carries the root isolation of `live-test-common.mjs` (lineage variables
 * unset, identity and denial variables blank) and the private config root of `setup()`. The other exports work on
 * any terminal address: submit a prompt, press keys, read the screen and its footer, read a terminal's facts, list the
 * terminals below one, follow their statuses, and wait for a terminal to end.
 *
 * Usage:
 *   const ctx = setup("my-live-test");
 *   try {
 *     await withHerdrAppSpace({ script: "test-live-my-thing", name: "my-thing", folder: ctx.tmpRoot }, async (space) => {
 *       const pi = await space.startPi(ctx);
 *       submit(pi.terminal, "Launch ... then reply exactly DONE.");
 *       await waitFor(() => terminalStatus(pi.terminal) === "idle" && parentSaid(ctx, "DONE"), 300_000, "DONE");
 *       pressKeys(pi.terminal, "esc");
 *     });
 *   } finally {
 *     ctx.cleanup();
 *   }
 */
import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import process from "node:process";
import { rootIsolationBlankAssignments, rootIsolationUnsetFlags } from "./live-test-common.mjs";
import { acquireLiveWindowLock } from "./live-test-guard.mjs";
import { sleep } from "./live-test-poll.mjs";
import { registerSignalCleanup } from "./live-test-teardown.mjs";

const CLI_TIMEOUT_MS = 10_000;

const POLL_INTERVAL_MS = 500;

/** How long a TUI Pi gets to report its first idle status. */
const PI_STARTUP_TIMEOUT_MS = 60_000;

/** How long a new shell terminal gets before the first typed command. */
const SHELL_SETTLE_MS = 1500;

/** How long cleanup waits for the killed terminals and the closed space to disappear. */
const CLEANUP_TIMEOUT_MS = 15_000;

const repoRoot = resolve(import.meta.dirname, "..");

const extensionSource = join(repoRoot, "src", "index.ts");

export function shellQuote(value) {
	return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/**
 * The environment of every herdr-core and herdr-app call: the caller's own without its terminal identity, so the
 * commands act as a person at the keyboard. From inside a terminal, `hc send` wraps the text in an
 * `<hc from="...">` tag, and Pi then reads `/quit` as a message instead of a command.
 */
function personEnv() {
	const env = { ...process.env };
	delete env.HC_TERMINAL_ID;
	delete env.HC_SCOPE;

	return env;
}

function run(bin, args) {
	return execFileSync(bin, args, {
		encoding: "utf8",
		timeout: CLI_TIMEOUT_MS,
		stdio: ["ignore", "pipe", "pipe"],
		env: personEnv(),
	});
}

/** Whether `bin` is an executable file in a PATH directory, the lookup `execFileSync` does. */
function onPath(bin) {
	return (process.env.PATH ?? "").split(delimiter).some((dir) => {
		if (!dir) return false;

		try {
			accessSync(join(dir, bin), constants.X_OK);

			return statSync(join(dir, bin)).isFile();
		} catch {
			return false;
		}
	});
}

/** Stop before any lock or Herdr call when the system under test is not installed. */
function requireHerdrApp() {
	const missing = ["herdr-core", "herdr-app"].filter((bin) => !onPath(bin));

	if (missing.length > 0) {
		throw new Error(
			`This live test requires the Herdr app: herdr-core and herdr-app on PATH (missing: ${missing.join(", ")}).`,
		);
	}
}

/** A herdr-core command's JSON output. On failure herdr-core prints an error object on stderr and exits non-zero. */
function hcJson(args) {
	return JSON.parse(run("herdr-core", [...args, "--json"]));
}

function appJson(args) {
	return JSON.parse(run("herdr-app", args));
}

/** Run a cleanup step; a failure becomes a text, never an exception. */
function attempt(what, step) {
	try {
		step();

		return undefined;
	} catch (error) {
		return `${what} failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
	}
}

/** herdr-core's `kind` of a failed command, from the error object it prints on stderr. */
function hcErrorKind(error) {
	try {
		return JSON.parse(String(error?.stderr ?? "")).error?.kind;
	} catch {
		return undefined;
	}
}

/**
 * One terminal's facts from `hc get`, or undefined once herdr-core no longer knows it. `status` is an object
 * (`{app, state, msg}`), `labels` holds the app placement (`herdr.space`, `herdr.tab`) and pi-subagents' labels.
 */
export function terminalFacts(address) {
	try {
		return hcJson(["get", address]);
	} catch (error) {
		if (hcErrorKind(error) === "not_found") return undefined;
		throw new Error(`hc get ${address} failed: ${String(error?.stderr ?? "").trim() || error.message}`, {
			cause: error,
		});
	}
}

/** The program status a terminal reports (`idle`, `working`, `done`, ...), or undefined. */
export function terminalStatus(address) {
	return terminalFacts(address)?.status?.state;
}

/** Whether the Herdr app shows this terminal as a pane: a placed terminal carries `herdr.space` and `herdr.tab`. */
export function isShownPane(facts) {
	return Boolean(facts?.labels?.["herdr.space"] && facts.labels["herdr.tab"]);
}

/** The addresses of every terminal below `root`, from hc's parent links. `all` adds finished terminals. */
export function descendantTerminals(root, { all = false } = {}) {
	return descendantsIn(hcJson(all ? ["ls", "--all"] : ["ls"]).terminals, [root]);
}

function descendantsIn(terminals, roots) {
	const found = [];
	const queue = [...roots];

	while (queue.length > 0) {
		const parent = queue.shift();

		for (const terminal of terminals) {
			if (terminal.parent === parent && !found.includes(terminal.address) && !roots.includes(terminal.address)) {
				found.push(terminal.address);
				queue.push(terminal.address);
			}
		}
	}

	return found;
}

/** Paste text into a terminal and press Enter (`hc send`): a prompt, or a slash command such as `/reload`. */
export function submit(address, text) {
	run("herdr-core", ["send", address, text]);
}

/** Press named keys in a terminal (`hc keys`): `esc`, `enter`, `up`, `ctrl+c`, ... */
export function pressKeys(address, ...keys) {
	run("herdr-core", ["keys", address, ...keys]);
}

/** A terminal's screen as text, with `history` lines of scrollback above it. */
export function readScreen(address, { history = 0 } = {}) {
	return hcJson(["read", address, "--lines", String(history)]).text ?? "";
}

/**
 * Close the app pane that shows a terminal, as a person closing it in the window does (`pane.close` ends its
 * terminal). Throws when no pane of the open window shows the terminal.
 */
export function closePaneOf(address) {
	const pane = appJson(["ls"])
		.spaces.flatMap((space) => space.tabs)
		.flatMap((tab) => tab.terminals)
		.find((entry) => entry.terminal === address)?.pane;

	if (!pane) throw new Error(`no Herdr app pane shows terminal ${address}`);
	run("herdr-app", ["do", "pane.close", "--pane", pane]);
}

/** The footer of a Pi TUI screen: the lines below its last horizontal rule, where statuses show. */
export function footerOf(screen) {
	const lines = screen.split("\n");
	const rule = lines.findLastIndex((line) => /^─{10,}/.test(line.trim()));

	return rule === -1 ? "" : lines.slice(rule + 1).join("\n");
}

/** Poll `probe` (may be async) until it returns a truthy value and return it; throw after `timeoutMs` naming `what`. */
export async function waitFor(probe, timeoutMs, what) {
	const deadline = Date.now() + timeoutMs;

	while (Date.now() < deadline) {
		// oxlint-disable-next-line no-await-in-loop -- each probe reads live state after the previous one.
		const value = await probe();

		if (value) return value;
		// oxlint-disable-next-line no-await-in-loop -- the poll interval itself.
		await sleep(POLL_INTERVAL_MS);
	}

	throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
}

/** Wait until a terminal's program has ended; resolves to `finished` (still listed) or `removed` (no longer known). */
export function waitForTerminalEnd(address, timeoutMs) {
	return waitFor(
		() => {
			const facts = terminalFacts(address);

			if (facts === undefined) return "removed";

			return facts.state === "live" ? undefined : facts.state;
		},
		timeoutMs,
		`terminal ${address} to end`,
	);
}

/**
 * Records every terminal below `root` while a scenario runs, in `entries` (address to `{ first, last, statuses,
 * titles }`): the facts it was first and last seen with, and each status and title it showed. Call `update()` from a
 * poll; it returns the facts of the terminals below `root` right now.
 */
export function createDescendantLog(root) {
	const entries = new Map();

	return {
		entries,
		update() {
			const current = [];

			for (const address of descendantTerminals(root)) {
				const facts = terminalFacts(address);

				if (!facts) continue;
				current.push(facts);
				const seen = entries.get(address) ?? { first: facts, statuses: [], titles: [] };
				seen.last = facts;
				const state = facts.status?.state;

				if (state && seen.statuses.at(-1) !== state) seen.statuses.push(state);

				if (facts.title && !seen.titles.includes(facts.title)) seen.titles.push(facts.title);
				entries.set(address, seen);
			}

			return current;
		},
	};
}

/**
 * Follow hc's events for the children of a terminal: every status each child reports, in order, in `statuses`
 * (address to states). Polling misses a status shorter than a poll interval, such as the `done` a print-mode child
 * reports just before it exits. Call `stop()` when the scenario is over.
 */
export function followChildStatuses(parentTerminal) {
	const statuses = new Map();

	const events = spawn("herdr-core", ["events", "--children-of", parentTerminal, "--json"], {
		stdio: ["ignore", "pipe", "ignore"],
		env: personEnv(),
	});

	let pending = "";

	events.stdout.on("data", (chunk) => {
		pending += chunk.toString();
		const lines = pending.split("\n");
		pending = lines.pop() ?? "";

		for (const line of lines) {
			if (!line.trim()) continue;
			const event = JSON.parse(line).params;
			const state = event?.type === "status" ? event.data?.status?.state : undefined;

			if (!state) continue;
			const states = statuses.get(event.terminal) ?? [];

			if (states.at(-1) !== state) states.push(state);
			statuses.set(event.terminal, states);
		}
	});

	return { statuses, stop: () => events.kill() };
}

/** The `pi` a run starts: PI_E2E_PI_BIN, else the `pi` on PATH. */
function resolvePiBin() {
	return process.env.PI_E2E_PI_BIN ?? run("sh", ["-c", "command -v pi"]).trim();
}

/**
 * The shell command that starts this checkout's Pi as a root session of `ctx` (from `setup()`): lineage variables
 * unset and identity and denial variables blank (as `buildRootPiEnv` does), the private config root, artifacts and a
 * trace log in the temp root, then `env` (which wins), then Pi with `--model ctx.model`, its session dir, and `args`.
 * With `print`, Pi runs `-p <print>`.
 */
export function rootPiCommand(ctx, { cwd = ctx.tmpRoot, piBin = resolvePiBin(), env = {}, args = [], print } = {}) {
	const assignments = Object.entries({
		PI_SUBAGENT_DISABLE_AMBIENT_AWARENESS: "1",
		PI_SUBAGENT_PI_COMMAND: piBin,
		PI_CODING_AGENT_DIR: ctx.configDir,
		PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
		PI_SUBAGENT_TRACE_LOG: join(ctx.tmpRoot, "subagent-trace.log"),
		...env,
	}).map(([key, value]) => `${key}=${shellQuote(value)}`);

	const piArgs = [
		"--model",
		ctx.model,
		"--no-approve",
		"--no-extensions",
		"-e",
		extensionSource,
		"--session-dir",
		ctx.sessionDir,
		"--no-context-files",
		...args,
		...(print === undefined ? [] : ["-p", print]),
	];

	return [
		`cd ${shellQuote(cwd)} && env`,
		rootIsolationUnsetFlags(),
		rootIsolationBlankAssignments(),
		...assignments,
		shellQuote(piBin),
		...piArgs.map(shellQuote),
	].join(" ");
}

/** Sleep without the event loop: cleanup also runs from a signal handler. */
function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Open a test space in the running Herdr app, run `scenario(space)`, and clean up whatever happens. `script` names the
 * live window lock holder; `name` and `folder` name the space and its terminals' folder; `ctx` (from `setup()`), when
 * given, is cleaned up too when a signal ends the run (otherwise its owner cleans it up). Resolves to the scenario's
 * value; rejects with the scenario's error, or with the leftovers when cleanup left a terminal or the space behind.
 *
 * The space handle:
 * - `id`, `tab`, `shell`: the space, its first tab, and that tab's shell terminal.
 * - `newTab(name)`: a new tab in the space with a shell terminal; resolves to `{ tab, terminal }`.
 * - `startPi(ctx, { terminal = shell, cwd, env, args, print, waitForStartup = true })`: types `rootPiCommand` into the
 *   shell terminal. A TUI Pi resolves once it reports `idle`; a print-mode Pi (`print: prompt`) resolves at once.
 *   Resolves to `{ terminal, exited(timeoutMs) }`; `exited` resolves to Pi's exit code once its shell prints it.
 * - `tabs()`: the space's tabs from the app, as `{ id, name, terminals }`.
 */
export async function withHerdrAppSpace({ script, name, folder, ctx }, scenario) {
	requireHerdrApp();
	const releaseLock = acquireLiveWindowLock(script);
	const roots = [];
	const state = { spaceId: undefined, roots, focusBefore: {}, releaseLock };
	let leftovers;

	const cleanup = () => {
		leftovers ??= cleanupSpace(state);

		return leftovers;
	};

	const unregister = registerSignalCleanup(() => {
		const left = cleanup();
		ctx?.cleanup();

		return left;
	});

	// A crash ends the process without unwinding the scenario, so clean up from the event itself. SIGINT, SIGTERM and
	// SIGHUP run the cleanup registered above instead.
	const cleanupBeforeDeath = () => {
		for (const leftover of cleanup()) console.error(`cleanup: ${leftover}`);
		ctx?.cleanup();
	};

	// Node's monitor runs before its default handling of an uncaught exception, and of an unhandled rejection, which
	// Node raises as one; the process then still crashes with its error.
	process.on("uncaughtExceptionMonitor", cleanupBeforeDeath);

	try {
		state.focusBefore = appJson(["status"]);
		const created = appJson(["do", "space.new", "--name", name, "--folder", folder]);
		state.spaceId = created.space;
		roots.push(created.terminal);
		await sleep(SHELL_SETTLE_MS);

		const space = {
			id: created.space,
			tab: created.tab,
			shell: created.terminal,
			async newTab(tabName) {
				const tab = appJson(["do", "tab.new", "--space", created.space, "--name", tabName, "--folder", folder]);
				roots.push(tab.terminal);
				await sleep(SHELL_SETTLE_MS);

				return { tab: tab.tab, terminal: tab.terminal };
			},
			startPi: (runCtx, options = {}) => startPi(runCtx, { terminal: created.terminal, ...options }),
			tabs() {
				const entry = appJson(["ls"]).spaces.find((candidate) => candidate.id === created.space);

				return (entry?.tabs ?? []).map((tab) => ({
					id: tab.id,
					name: tab.name,
					terminals: tab.terminals.map((terminal) => terminal.terminal),
				}));
			},
		};

		const value = await scenario(space);
		const left = cleanup();

		if (left.length > 0) throw new Error(`Herdr app cleanup left: ${left.join("; ")}`);

		return value;
	} catch (error) {
		for (const leftover of cleanup()) console.error(`cleanup: ${leftover}`);
		throw error;
	} finally {
		unregister();
		process.off("uncaughtExceptionMonitor", cleanupBeforeDeath);
	}
}

async function startPi(ctx, { terminal, waitForStartup = true, ...commandOptions }) {
	const exitMark = `pi-exit-${Date.now().toString(36)}`;
	// The shell echoes the typed line; the mark is printed from two arguments, so only the printf output matches.
	const printMark = `printf '\\n%s%s:%s\\n' ${shellQuote(exitMark.slice(0, 4))} ${shellQuote(exitMark.slice(4))} "$?"`;
	submit(terminal, `${rootPiCommand(ctx, commandOptions)}; ${printMark}`);
	const markPattern = new RegExp(`${exitMark}:(\\d+)`);

	const exited = async (timeoutMs) =>
		Number(
			await waitFor(
				() => markPattern.exec(readScreen(terminal, { history: 200 }))?.[1],
				timeoutMs,
				`Pi in ${terminal} to exit`,
			),
		);

	if (commandOptions.print === undefined && waitForStartup) {
		await waitFor(() => terminalStatus(terminal) === "idle", PI_STARTUP_TIMEOUT_MS, `Pi in ${terminal} to start`);
	}

	return { terminal, exited };
}

/**
 * Kill and remove every terminal below the space's shells (deepest first) and the shells, close the space, restore
 * the focus, and release the lock. Returns what is still listed afterwards. Synchronous, so a signal handler can run
 * it to the end.
 */
function cleanupSpace({ spaceId, roots, focusBefore, releaseLock }) {
	const failures = [];

	// Each step runs even when an earlier one fails, so a failed terminal listing never keeps the space open.
	let owned = roots;

	try {
		const known = hcJson(["ls", "--all"]).terminals;
		owned = [...descendantsIn(known, roots).toReversed(), ...roots];

		for (const address of owned) {
			if (known.find((terminal) => terminal.address === address)?.state === "live") {
				attempt(`hc kill ${address}`, () => run("herdr-core", ["kill", address]));
			}
		}

		for (const address of owned) attempt(`hc rm ${address}`, () => run("herdr-core", ["rm", address]));
	} catch (error) {
		failures.push(`removing terminals failed: ${error instanceof Error ? error.message : String(error)}`);
	}

	try {
		if (spaceId && appJson(["ls"]).spaces.some((candidate) => candidate.id === spaceId)) {
			const failure = attempt(`closing space ${spaceId}`, () =>
				run("herdr-app", ["do", "space.close", "--id", spaceId, "--confirmed", "true"]),
			);

			if (failure) failures.push(failure);
		}
	} catch (error) {
		failures.push(`listing spaces failed: ${error instanceof Error ? error.message : String(error)}`);
	}

	for (const [command, flag, value] of [
		["space.select", "--id", focusBefore?.space],
		["tab.select", "--id", focusBefore?.tab],
		["pane.focus", "--pane", focusBefore?.focused_pane],
	]) {
		if (value) attempt(command, () => run("herdr-app", ["do", command, flag, value]));
	}

	try {
		failures.push(...waitForNothingLeft(spaceId, owned));
	} catch (error) {
		failures.push(`cleanup check failed: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		releaseLock();
	}

	return failures;
}

function leftoversOf(spaceId, owned) {
	const known = hcJson(["ls", "--all"]).terminals;

	const listed = [...new Set([...owned, ...descendantsIn(known, owned)])].filter((address) =>
		known.some((terminal) => terminal.address === address),
	);

	const spaceOpen = spaceId !== undefined && appJson(["ls"]).spaces.some((candidate) => candidate.id === spaceId);

	return [
		...listed.map((address) => `terminal ${address} is still listed by herdr-core`),
		...(spaceOpen ? [`space ${spaceId} is still open in the Herdr app`] : []),
	];
}

function waitForNothingLeft(spaceId, owned) {
	const deadline = Date.now() + CLEANUP_TIMEOUT_MS;
	let leftovers = leftoversOf(spaceId, owned);

	while (leftovers.length > 0 && Date.now() < deadline) {
		sleepSync(POLL_INTERVAL_MS);

		// A terminal that was still ending during the first pass is finished now and can be removed.
		const known = hcJson(["ls", "--all"]).terminals;

		for (const address of [...owned, ...descendantsIn(known, owned)]) {
			attempt(`hc rm ${address}`, () => run("herdr-core", ["rm", address]));
		}

		leftovers = leftoversOf(spaceId, owned);
	}

	return leftovers;
}
