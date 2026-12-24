import { launchedParentPid } from "../launch/child-launch-env.ts";

export function parentProcessGone(env: NodeJS.ProcessEnv) {
	const pid = launchedParentPid(env);

	if (pid === undefined) return false;

	try {
		process.kill(pid, 0);

		return false;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") return true;

		if (error instanceof Error && "code" in error && error.code === "EPERM") return false;

		throw new Error(`Checking the parent process ${pid} failed: ${String(error)}`, { cause: error });
	}
}
