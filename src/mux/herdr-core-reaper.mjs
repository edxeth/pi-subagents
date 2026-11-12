#!/usr/bin/env node
/**
 * Removes one hosted background child's herdr-core terminal once it finishes (README "Background children"). The
 * child starts this program when its session ends and the Pi process that would collect its output is gone, in a
 * terminal of its own without a parent that herdr-core removes once this program exits, so this program outlives the
 * child's terminal. It leaves a terminal that another program removed, or that names another owner, alone.
 *
 * Arguments: the herdr-core binary, the terminal address, the owner label value the child read, and the deadline in
 * milliseconds. Node only: it runs outside Pi.
 */
import { execFileSync } from "node:child_process";

const OWNER_LABEL = "pi-subagents.owner.v1";

const BACKGROUND_LABEL = "pi-subagents.background.v1";

// hc's exit code for a terminal that does not exist.
const EXIT_NOT_FOUND = 3;

const POLL_MS = 250;

const CLI_TIMEOUT_MS = 10_000;

const [binary, terminal, owner, deadlineText] = process.argv.slice(2);

const deadlineMs = Number(deadlineText);

if (!binary || !terminal || !owner || !Number.isFinite(deadlineMs)) {
	process.stderr.write("herdr-core-reaper: usage: <herdr-core binary> <terminal> <owner> <deadline ms>\n");
	process.exit(2);
}

// A terminal of another machine (`machine/t7`) belongs to the Pi processes of that machine.
if (terminal.includes("/")) {
	process.stderr.write(`herdr-core-reaper: ${terminal} is a terminal of another machine\n`);
	process.exit(2);
}

/** Whether the terminal is still the hosted terminal the child handed off: the hosted marker and the same owner. */
function isHandedOffTerminal(facts) {
	return facts.labels?.[BACKGROUND_LABEL] === "1" && facts.labels?.[OWNER_LABEL] === owner;
}

/** The terminal's facts, or "missing" once herdr-core no longer knows it; undefined when herdr-core did not answer. */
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
