import { relative } from "node:path";

export default async function* testDurationsReporter(source) {
	const durations = new Map();

	for await (const event of source) {
		if (event.type !== "test:complete") continue;

		const { file, entryFile, details } = event.data;

		if (!file || entryFile !== undefined || details?.duration_ms === undefined) continue;

		durations.set(relative(process.cwd(), file), details.duration_ms);
	}

	const sorted = [...durations].toSorted(([a], [b]) => a.localeCompare(b));

	yield `${JSON.stringify(Object.fromEntries(sorted), null, "\t")}\n`;
}
