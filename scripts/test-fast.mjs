#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

const FAST_FILE_MS = 4000;

const cacheDir = join(process.cwd(), "node_modules", ".cache");

const durationsFile = join(cacheDir, "test-durations.json");

let durations;

try {
	durations = JSON.parse(readFileSync(durationsFile, "utf8"));
} catch (error) {
	console.error(
		`test:fast: cannot read ${durationsFile} (${error.message}). Run \`npm test\` once to record the durations.`,
	);
	process.exit(1);
}

const files = [...globSync("test/**/*.test.ts"), ...globSync("src/**/test/*.test.ts")].toSorted();

const fast = files.filter((file) => (durations[file] ?? 0) < FAST_FILE_MS);

console.error(
	`test:fast: running ${fast.length} of ${files.length} test files; ${files.length - fast.length} took ${FAST_FILE_MS} ms or more in the last full run.`,
);

if (fast.length === 0) {
	console.error("test:fast: no test file is under the limit, so there is nothing to run.");
	process.exit(1);
}

const run = spawnSync(process.execPath, ["--test", "--test-timeout=300000", ...fast], {
	stdio: "inherit",
	env: { ...process.env, NODE_COMPILE_CACHE: join(cacheDir, "node-compile-cache") },
});

if (run.error) throw run.error;

process.exit(run.status ?? 1);
