#!/usr/bin/env node
/**
 * The "long check" of the busy-parent benchmark (`test-e2e-live-busy-parent.mjs`): a parent model runs it as
 * an ordinary command. It prints `tick N` every 5 s for SLOW_CHECK_SECONDS (default 90, so the last line is
 * `tick 18`), then exits 0, or 3 when SLOW_CHECK_FAIL=1. Models do not reliably run `sleep`, hence a Node
 * script. It imports nothing from this checkout, so plain `node` runs it from any directory.
 *
 * When SLOW_CHECK_RECORD names a file, the fixture appends one JSON line when it starts and one with its exit
 * status when it ends: the benchmark's own record of how often it ran and how it ended, whatever the model's
 * command line around it (`node fixture; echo $?` hides a non-zero status from Pi's bash result).
 */
import { appendFileSync } from "node:fs";
import process from "node:process";

/** Kept equal to SLOW_CHECK_TICK_SECONDS in live-busy-parent-measure.mjs, which derives the last line from it. */
const TICK_MS = 5000;

const DEFAULT_SECONDS = 90;

const FAIL_EXIT_CODE = 3;

const BAD_INPUT_EXIT_CODE = 2;

const raw = process.env.SLOW_CHECK_SECONDS ?? String(DEFAULT_SECONDS);

const seconds = Number(raw);

if (raw.trim() === "" || !Number.isInteger(seconds) || seconds < 0) {
	console.error(`slow-check: SLOW_CHECK_SECONDS must be a whole number of seconds, got ${JSON.stringify(raw)}`);
	process.exit(BAD_INPUT_EXIT_CODE);
}

const exitCode = process.env.SLOW_CHECK_FAIL === "1" ? FAIL_EXIT_CODE : 0;

const record = process.env.SLOW_CHECK_RECORD;

function note(event, extra = {}) {
	if (record) appendFileSync(record, `${JSON.stringify({ event, pid: process.pid, at: Date.now(), ...extra })}\n`);
}

const ticks = Math.floor((seconds * 1000) / TICK_MS);

let tick = 0;

function step() {
	if (tick >= ticks) {
		note("end", { exit: exitCode, ticks: tick });
		process.exitCode = exitCode;

		return;
	}

	setTimeout(() => {
		tick += 1;
		console.log(`tick ${tick}`);
		step();
	}, TICK_MS);
}

note("start", { seconds });

step();
