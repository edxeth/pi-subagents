import { lazyTypeboxSchemas } from "../tools/optional-dependency.ts";

const RUNNING_SUBAGENT_COUNT_KEY = Symbol.for("pi-subagents/running-subagent-count");

type RunningSubagentCountGetter = () => number;

const countSchemas = lazyTypeboxSchemas((Type) => ({
	getter: Type.Function([], Type.Unknown()),
	liveCount: Type.Number({ exclusiveMinimum: 0 }),
}));

function isCallableCountGetter(value: unknown): value is RunningSubagentCountGetter {
	const typebox = countSchemas();

	if (typebox) return typebox.Value.Check(typebox.schemas.getter, value);

	return value != null;
}

function isLiveSubagentCount(value: unknown): value is number {
	const typebox = countSchemas();

	if (typebox) return typebox.Value.Check(typebox.schemas.liveCount, value);

	return Number.isFinite(value) && Object.is(Number(value), value) && Number(value) > 0;
}

export function publishRunningSubagentCount(getCount: RunningSubagentCountGetter) {
	Object.defineProperty(globalThis, RUNNING_SUBAGENT_COUNT_KEY, {
		value: getCount,
		configurable: true,
		enumerable: true,
		writable: true,
	});
}

export function getPublishedRunningSubagentCount() {
	const getCount = Object.getOwnPropertyDescriptor(globalThis, RUNNING_SUBAGENT_COUNT_KEY)?.value;

	if (!isCallableCountGetter(getCount)) return 0;
	const count = getCount();

	return isLiveSubagentCount(count) ? count : 0;
}

export function clearPublishedRunningSubagentCountForTest() {
	Reflect.deleteProperty(globalThis, RUNNING_SUBAGENT_COUNT_KEY);
}
