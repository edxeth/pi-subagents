import { lazyTypeboxSchemas } from "../tools/optional-dependency.ts";

// Validated through the optional loader, never a static import: this module is
// part of the child extension graph, which must still load when typebox cannot
// be resolved.
const RUNNING_SUBAGENT_COUNT_KEY = Symbol.for("pi-subagents/running-subagent-count");

type RunningSubagentCountGetter = () => number;

/** Callable only: the published count is validated after each call, never trusted by type. */
const countSchemas = lazyTypeboxSchemas((Type) => ({
	getter: Type.Function([], Type.Unknown()),
	liveCount: Type.Number({ exclusiveMinimum: 0 }),
}));

function isCallableCountGetter(value: unknown): value is RunningSubagentCountGetter {
	const typebox = countSchemas();

	if (typebox) return typebox.Value.Check(typebox.schemas.getter, value);

	// Plain-JSON fallback: the symbol is only ever written by this package's typed
	// publisher, so without the schema engine the getter itself is trusted; the
	// count it returns is still validated below.
	return value != null;
}

function isLiveSubagentCount(value: unknown): value is number {
	const typebox = countSchemas();

	if (typebox) return typebox.Value.Check(typebox.schemas.liveCount, value);

	// Plain-JSON fallback: Number rewrites only actual numbers into themselves,
	// and Number.isFinite rejects NaN and the infinities.
	return Number.isFinite(value) && Object.is(Number(value), value) && Number(value) > 0;
}

/** Publish the live child count across separately loaded extension module graphs. */
export function publishRunningSubagentCount(getCount: RunningSubagentCountGetter): void {
	Object.defineProperty(globalThis, RUNNING_SUBAGENT_COUNT_KEY, {
		value: getCount,
		configurable: true,
		enumerable: true,
		writable: true,
	});
}

/** Read the live child count without requiring the main extension to be loaded. */
export function getPublishedRunningSubagentCount(): number {
	const getCount = Object.getOwnPropertyDescriptor(globalThis, RUNNING_SUBAGENT_COUNT_KEY)?.value;

	if (!isCallableCountGetter(getCount)) return 0;
	const count = getCount();

	return isLiveSubagentCount(count) ? count : 0;
}

export function clearPublishedRunningSubagentCountForTest(): void {
	Reflect.deleteProperty(globalThis, RUNNING_SUBAGENT_COUNT_KEY);
}
