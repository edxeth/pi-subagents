import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import process from "node:process";
import { rootIsolationBlankAssignments, rootIsolationUnsetFlags } from "./live-test-common.mjs";
import { acquireLiveWindowLock } from "./live-test-guard.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { registerSignalCleanup } from "./live-test-teardown.mjs";

const CLI_TIMEOUT_MS = 10_000;

const POLL_INTERVAL_MS = 500;

const PI_STARTUP_TIMEOUT_MS = 60_000;

const SHELL_READY_TIMEOUT_MS = 30_000;

const CLEANUP_TIMEOUT_MS = 15_000;

const repoRoot = resolve(import.meta.dirname, "..");

const extensionSource = join(repoRoot, "src", "index.ts");

export function shellQuote(value) {
	return `'${String(value).replaceAll("'", "'\\''")}'`;
}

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

function requireHerdrApp() {
	const missing = ["herdr-core", "herdr-app"].filter((bin) => !onPath(bin));

	if (missing.length > 0) {
		throw new Error(
			`This live test requires the Herdr app: herdr-core and herdr-app on PATH (missing: ${missing.join(", ")}).`,
		);
	}
}

function hcJson(args) {
	return JSON.parse(run("herdr-core", [...args, "--json"]));
}

function appJson(args) {
	return JSON.parse(run("herdr-app", args));
}

function attempt(what, step) {
	try {
		step();

		return undefined;
	} catch (error) {
		return `${what} failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
	}
}

function hcErrorKind(error) {
	try {
		return JSON.parse(String(error?.stderr ?? "")).error?.kind;
	} catch {
		return undefined;
	}
}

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

export function terminalStatus(address) {
	return terminalFacts(address)?.status?.state;
}

export function isShownPane(facts) {
	return Boolean(facts?.labels?.["herdr.space"] && facts.labels["herdr.tab"]);
}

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

export function submit(address, text) {
	run("herdr-core", ["send", address, text]);
}

export function pressKeys(address, ...keys) {
	run("herdr-core", ["keys", address, ...keys]);
}

export function readScreen(address, { history = 0 } = {}) {
	return hcJson(["read", address, "--lines", String(history)]).text ?? "";
}

export function closePaneOf(address) {
	const pane = appJson(["ls"])
		.spaces.flatMap((space) => space.tabs)
		.flatMap((tab) => tab.terminals)
		.find((entry) => entry.terminal === address)?.pane;

	if (!pane) throw new Error(`no Herdr app pane shows terminal ${address}`);
	run("herdr-app", ["do", "pane.close", "--pane", pane]);
}

export function footerOf(screen) {
	const lines = screen.split("\n");
	const rule = lines.findLastIndex((line) => /^─{10,}/.test(line.trim()));

	return rule === -1 ? "" : lines.slice(rule + 1).join("\n");
}

export async function waitFor(probe, timeoutMs, what) {
	const deadline = Date.now() + timeoutMs;

	while (Date.now() < deadline) {
		// oxlint-disable-next-line no-await-in-loop -- each probe reads live state after the previous one.
		const value = await probe();

		if (value) return value;
		// oxlint-disable-next-line no-await-in-loop -- the poll interval itself.
		await delay(POLL_INTERVAL_MS);
	}

	throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
}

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

function resolvePiBin() {
	return process.env.PI_E2E_PI_BIN ?? run("sh", ["-c", "command -v pi"]).trim();
}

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

function waitForShellPrompt(terminal) {
	return waitFor(() => readScreen(terminal).trim() !== "", SHELL_READY_TIMEOUT_MS, `the shell prompt in ${terminal}`);
}

function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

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

	const cleanupBeforeDeath = () => {
		for (const leftover of cleanup()) console.error(`cleanup: ${leftover}`);
		ctx?.cleanup();
	};

	process.on("uncaughtExceptionMonitor", cleanupBeforeDeath);

	try {
		state.focusBefore = appJson(["status"]);
		const created = appJson(["do", "space.new", "--name", name, "--folder", folder, "--focus", "false"]);
		state.spaceId = created.space;
		roots.push(created.terminal);
		await waitForShellPrompt(created.terminal);

		const space = {
			id: created.space,
			tab: created.tab,
			shell: created.terminal,
			async newTab(tabName) {
				const tab = appJson([
					"do",
					"tab.new",
					"--space",
					created.space,
					"--name",
					tabName,
					"--folder",
					folder,
					"--focus",
					"false",
				]);

				roots.push(tab.terminal);
				await waitForShellPrompt(tab.terminal);

				return { tab: tab.tab, terminal: tab.terminal };
			},
			startPi: (runCtx, options = {}) => startPi(runCtx, { terminal: created.terminal, ...options }),
			selectTab(tabId) {
				run("herdr-app", ["do", "space.select", "--id", created.space]);
				run("herdr-app", ["do", "tab.select", "--id", tabId]);
			},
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
	// WARNING: the shell echoes the typed line; print the mark from two arguments so only printf's output matches.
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

function cleanupSpace({ spaceId, roots, focusBefore, releaseLock }) {
	const failures = [];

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

		const known = hcJson(["ls", "--all"]).terminals;

		for (const address of [...owned, ...descendantsIn(known, owned)]) {
			attempt(`hc rm ${address}`, () => run("herdr-core", ["rm", address]));
		}

		leftovers = leftoversOf(spaceId, owned);
	}

	return leftovers;
}
