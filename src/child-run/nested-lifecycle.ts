// WARNING: every loaded copy of pi-subagents shares this name, also copies of another version: keep it and the value it holds.
const RUNNING_SUBAGENT_COUNT_KEY = Symbol.for("pi-subagents/running-subagent-count");

type RunningSubagentCountGetter = () => number;

export function publishRunningSubagentCount(getCount: RunningSubagentCountGetter) {
	Object.defineProperty(globalThis, RUNNING_SUBAGENT_COUNT_KEY, {
		value: getCount,
		configurable: true,
		enumerable: true,
		writable: true,
	});
}

export function getPublishedRunningSubagentCount() {
	const getCount: RunningSubagentCountGetter | undefined = Object.getOwnPropertyDescriptor(
		globalThis,
		RUNNING_SUBAGENT_COUNT_KEY,
	)?.value;

	return getCount?.() ?? 0;
}
