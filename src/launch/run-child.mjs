import { readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { spawn } from "node:child_process";

// One-shot child launcher. Reads the launch capsule written by the parent pi
// process, deletes it, and spawns the child with the merged environment:
//
//   child env = parent snapshot -> pane identity -> controlled overrides
//
// Env data crosses this boundary as JSON, never as shell source, so values and
// names with shell-hostile characters cannot become code. This file must stay
// plain JavaScript with no package imports: it runs under whatever runtime the
// parent used, in whatever shell the mux pane provided.

const capsulePath = process.argv[2];

if (!capsulePath) {
	process.stderr.write("run-child: missing capsule path\n");
	process.exit(2);
}

let capsuleSource;

try {
	// One-shot even on malformed input: consume the file before parsing it.
	capsuleSource = readFileSync(capsulePath, "utf8");
	unlinkSync(capsulePath);

	try {
		rmdirSync(dirname(capsulePath));
	} catch {
		// Directory not empty or already gone; the file itself is consumed.
	}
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

// The capsule is untrusted JSON and this launcher may import no validation
// library, so primitive string checks stay here, in the one place that owns the
// capsule's child-side validation. Every primitive string check below goes through this.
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

if (capsule.deriveZellijPaneSurface && isString(process.env.ZELLIJ_PANE_ID) && process.env.ZELLIJ_PANE_ID) {
	env.PI_SUBAGENT_SURFACE = `pane:${process.env.ZELLIJ_PANE_ID}`;
}

if (isString(capsule.processIdFile) && capsule.processIdFile) {
	writeFileSync(capsule.processIdFile, `${process.pid}\n`, "utf8");
}

const clearProcessId = () => {
	if (!isString(capsule.processIdFile) || !capsule.processIdFile) return;

	try {
		unlinkSync(capsule.processIdFile);
	} catch {}
};

// Spawn acknowledgement for a parent that waits for it: the capsule names a
// marker for a started child and one for a child that could not start. Each is
// written whole (temporary file, then rename), so the parent never reads half.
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

const child = spawn(capsule.command, capsule.args, {
	cwd: capsule.cwd || undefined,
	env,
	stdio: "inherit",
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
	process.on(signal, () => child.kill(signal));
}

child.on("spawn", () => {
	started = true;
	writeMarker(capsule.spawnedFile, `${child.pid}\n`);
});

child.on("error", (error) => {
	clearProcessId();
	const message = error?.message ?? String(error);

	// An error after the spawn event (a failed kill) does not mean the child never ran.
	if (!started) writeMarker(capsule.spawnFailedFile, `${message}\n`);
	process.stderr.write(`run-child: ${message}\n`);
	process.exit(1);
});

child.on("exit", (code, signal) => {
	clearProcessId();

	if (signal) {
		// Re-raise with default handlers so the launcher dies by the same signal;
		// our forwarders would otherwise swallow the self-kill and exit 0.
		for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.removeAllListeners(name);
		process.kill(process.pid, signal);
	} else {
		process.exit(code ?? 1);
	}
});
