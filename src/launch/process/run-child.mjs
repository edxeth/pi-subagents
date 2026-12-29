import { existsSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { constants } from "node:os";

const capsulePath = process.argv[2];

const START_GATE_POLL_MS = 25;

const EXIT_REPORT_TIMEOUT_MS = 1000;

// WARNING: keep equal to LAUNCHER_KILL_GRACE_MS (src/process/launcher-link.ts), which this file cannot import: the parent's pane watch waits that long, plus a margin, for the end this launcher reports. A healthy child needs up to 10 s to end its own subagents and capture their worktrees.
const CHILD_QUIT_GRACE_MS = 12_000;

if (!capsulePath) {
	process.stderr.write("run-child: missing capsule path\n");
	process.exit(2);
}

let capsuleSource;

try {
	// WARNING: consume the capsule before parsing it, so even malformed input is read once.
	capsuleSource = readFileSync(capsulePath, "utf8");
	unlinkSync(capsulePath);

	try {
		rmdirSync(dirname(capsulePath));
	} catch {}
} catch (error) {
	process.stderr.write(`run-child: cannot read capsule ${capsulePath}: ${error?.message ?? error}\n`);
	process.exit(2);
}

let capsule;

try {
	capsule = JSON.parse(capsuleSource);
} catch (error) {
	process.stderr.write(`run-child: cannot parse capsule ${capsulePath}: ${error?.message ?? error}\n`);
	process.exit(2);
}

function envNameMatches(name, pattern) {
	if (!pattern.includes("*")) return name === pattern;
	const segments = pattern.split("*");
	let cursor = 0;

	for (let index = 0; index < segments.length; index++) {
		const segment = segments[index];

		if (index === 0) {
			if (!name.startsWith(segment)) return false;
			cursor = segment.length;
			continue;
		}

		if (index === segments.length - 1) {
			return name.slice(cursor).endsWith(segment);
		}

		const found = name.indexOf(segment, cursor);

		if (found === -1) return false;
		cursor = found + segment.length;
	}

	return true;
}

function isString(value) {
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- dependency-free launcher: JSON capsule fields and process.env values can only be told apart by primitive type.
	return typeof value === "string";
}

function pickPaneIdentity(paneEnv, patterns) {
	const picked = {};

	if (!Array.isArray(patterns)) return picked;

	for (const [key, value] of Object.entries(paneEnv)) {
		if (!isString(value) || value === "") continue;

		if (patterns.some((pattern) => isString(pattern) && envNameMatches(key, pattern))) {
			picked[key] = value;
		}
	}

	return picked;
}

function mergeEnv(parts) {
	const env = {};

	for (const part of parts) Object.assign(env, part);

	for (const key of Object.keys(env)) {
		if (key.includes("=") || key.includes("\0") || !isString(env[key])) delete env[key];
	}

	return env;
}

const env = mergeEnv([capsule.parentEnv, pickPaneIdentity(process.env, capsule.paneIdentityKeys), capsule.overrides]);

function openParentLink(address) {
	if (!address || !isString(address.socketPath) || !isString(address.token) || address.token.includes("\n")) {
		return undefined;
	}

	const socket = connect(address.socketPath);
	socket.on("error", () => {});
	socket.unref();
	socket.write(`${address.token}\n`);

	return socket;
}

const parentLink = openParentLink(capsule.link);

let leaving = false;

function reportExit(status, leave) {
	if (leaving) return;
	leaving = true;
	let left = false;

	const leaveOnce = () => {
		if (left) return;
		left = true;
		leave();
	};

	if (!parentLink || parentLink.destroyed || !parentLink.writable) return leaveOnce();
	parentLink.ref();
	setTimeout(leaveOnce, EXIT_REPORT_TIMEOUT_MS);
	parentLink.end(`exit ${status}\n`, leaveOnce);
}

const clearProcessId = () => {
	if (!isString(capsule.processIdFile) || !capsule.processIdFile) return;

	try {
		unlinkSync(capsule.processIdFile);
	} catch {}
};

function writeMarker(path, text) {
	if (!isString(path) || !path) return;

	const temporary = `${path}.${process.pid}.tmp`;

	try {
		writeFileSync(temporary, text, "utf8");
		renameSync(temporary, path);
	} catch (error) {
		process.stderr.write(`run-child: cannot write ${path}: ${error?.message ?? error}\n`);
	}
}

let started = false;

const stdinText = isString(capsule.stdinText) ? capsule.stdinText : undefined;

let stdin = "inherit";

if (stdinText !== undefined) stdin = "pipe";
else if (capsule.stdinIgnore === true) stdin = "ignore";

const forwardSignals = capsule.forwardSignals !== false;

let child;

let killTimer;

// WARNING: a child with a blocked event loop never handles the signal, and once its pane is closed only this launcher can still end it. Not after SIGINT, which asks for no exit, and not without forwarding: there the parent signals and kills the whole group itself.
function forwardSignal(signal) {
	child.kill(signal);

	if (signal !== "SIGINT") killTimer ??= setTimeout(() => child.kill("SIGKILL"), CHILD_QUIT_GRACE_MS);
}

for (const [signal, number] of [
	["SIGINT", 2],
	["SIGTERM", 15],
	["SIGHUP", 1],
]) {
	process.on(signal, () => {
		if (!child) return reportExit(128 + number, () => process.exit(128 + number));

		if (forwardSignals) forwardSignal(signal);
	});
}

function startChild() {
	if (leaving) return;
	child = spawn(capsule.command, capsule.args, {
		cwd: capsule.cwd || undefined,
		env,
		stdio: [stdin, "inherit", "inherit"],
	});

	if (stdinText !== undefined) {
		child.stdin.on("error", (error) => process.stderr.write(`run-child: stdin: ${error?.message ?? error}\n`));
		child.stdin.end(stdinText);
	}

	child.on("spawn", () => {
		started = true;
		writeMarker(capsule.spawnedFile, `${child.pid}\n`);
	});

	child.on("error", (error) => {
		clearProcessId();
		const message = error?.message ?? String(error);

		if (!started) writeMarker(capsule.spawnFailedFile, `${message}\n`);
		process.stderr.write(`run-child: ${message}\n`);
		reportExit(1, () => process.exit(1));
	});

	child.on("exit", (code, signal) => {
		clearTimeout(killTimer);
		clearProcessId();

		if (signal) {
			reportExit(128 + (constants.signals[signal] ?? 0), () => {
				// WARNING: drop the forwarders before re-raising, or they swallow the self-kill and the launcher exits 0.
				for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.removeAllListeners(name);
				process.kill(process.pid, signal);
			});
		} else {
			reportExit(code ?? 1, () => process.exit(code ?? 1));
		}
	});
}

if (isString(capsule.processIdFile) && capsule.processIdFile) {
	writeFileSync(capsule.processIdFile, `${process.pid}\n`, "utf8");
}

const startGateFile = isString(capsule.startGateFile) ? capsule.startGateFile : "";

if (startGateFile) {
	const deadline = Date.now() + (Number.isFinite(capsule.startGateTimeoutMs) ? capsule.startGateTimeoutMs : 0);

	const gateCheck = setInterval(() => {
		if (existsSync(startGateFile)) {
			clearInterval(gateCheck);

			try {
				unlinkSync(startGateFile);
				rmdirSync(dirname(startGateFile));
			} catch {}

			startChild();
		} else if (Date.now() >= deadline) {
			clearInterval(gateCheck);
			clearProcessId();
			process.stderr.write("run-child: the parent did not open the start gate in time; the child was not started\n");
			reportExit(3, () => process.exit(3));
		}
	}, START_GATE_POLL_MS);
} else {
	startChild();
}
