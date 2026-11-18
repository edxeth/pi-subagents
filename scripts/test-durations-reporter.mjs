/**
 * A node:test reporter that records how long each test file took: the elapsed time of the file's own process, in
 * milliseconds, as one JSON object keyed by the file's path from the working directory. `npm test` writes it to
 * `node_modules/.cache/test-durations.json`, and `scripts/test-fast.mjs` reads it to leave out the slow files.
 */
import { relative } from "node:path";

export default async function* testDurationsReporter(source) {
	const durations = new Map();

	for await (const event of source) {
		if (event.type !== "test:complete") continue;

		const { file, entryFile, details } = event.data;

		// The runner reports each test file once as a whole, without `entryFile`; every test inside the file carries
		// it. A test's own `file` is where it was declared, which can be a helper module, and nested or concurrent
		// tests overlap, so the sum of the tests is not the file's duration.
		if (!file || entryFile !== undefined || details?.duration_ms === undefined) continue;

		durations.set(relative(process.cwd(), file), details.duration_ms);
	}

	const sorted = [...durations].toSorted(([a], [b]) => a.localeCompare(b));

	yield `${JSON.stringify(Object.fromEntries(sorted), null, "\t")}\n`;
}
