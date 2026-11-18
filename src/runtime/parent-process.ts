const PI_SUBAGENT_PARENT_PID = "PI_SUBAGENT_PARENT_PID";

export function parentProcessEnv() {
	return { [PI_SUBAGENT_PARENT_PID]: String(process.pid) };
}

export function parentProcessGone(env: NodeJS.ProcessEnv) {
	const value = env[PI_SUBAGENT_PARENT_PID];

	if (value === undefined || !/^[1-9]\d*$/.test(value)) return false;

	try {
		process.kill(Number(value), 0);

		return false;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") return true;

		if (error instanceof Error && "code" in error && error.code === "EPERM") return false;

		throw new Error(`Checking the parent process ${value} failed: ${String(error)}`, { cause: error });
	}
}
