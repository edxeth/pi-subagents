#!/usr/bin/env node
import { execFileSync } from "node:child_process";

const EXIT_NOT_FOUND = 3;

const POLL_MS = 250;

const CLI_TIMEOUT_MS = 10_000;

const [binary, terminal, deadlineText, ...labels] = process.argv.slice(2);

const deadlineMs = Number(deadlineText);

if (!binary || !terminal || labels.length === 0 || !Number.isFinite(deadlineMs)) {
	process.stderr.write("herdr-core-reaper: usage: <herdr-core binary> <terminal> <deadline ms> <label=value>...\n");
	process.exit(2);
}

if (terminal.includes("/")) {
	process.stderr.write(`herdr-core-reaper: ${terminal} is a terminal of another machine\n`);
	process.exit(2);
}

function isHandedOffTerminal(facts) {
	const carried = new Set(Object.entries(facts.labels ?? {}).map(([key, value]) => `${key}=${value}`));

	return labels.every((label) => carried.has(label));
}

function readTerminal() {
	try {
		return JSON.parse(execFileSync(binary, ["get", terminal, "--json"], { encoding: "utf8", timeout: CLI_TIMEOUT_MS }));
	} catch (error) {
		return error?.status === EXIT_NOT_FOUND ? "missing" : undefined;
	}
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));

const deadline = Date.now() + deadlineMs;

while (Date.now() < deadline) {
	const facts = readTerminal();

	if (facts === "missing" || (facts && !isHandedOffTerminal(facts))) process.exit(0);

	if (facts?.state === "finished") {
		try {
			execFileSync(binary, ["rm", terminal], { encoding: "utf8", timeout: CLI_TIMEOUT_MS });
		} catch (error) {
			if (error?.status !== EXIT_NOT_FOUND) {
				process.stderr.write(`herdr-core-reaper: rm ${terminal} failed: ${error?.message ?? error}\n`);
				process.exit(1);
			}
		}

		process.exit(0);
	}

	Atomics.wait(sleeper, 0, 0, POLL_MS);
}

process.stderr.write(`herdr-core-reaper: terminal ${terminal} did not finish within ${deadlineMs} ms\n`);

process.exit(1);
