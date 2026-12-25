import { hasErrorCode } from "../error-code.ts";

export type SignalProbe = Pick<NodeJS.Process, "kill">;

export function isPidAlive(pid: number | null | undefined) {
	if (!pid || pid <= 0) return false;

	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		return hasErrorCode(error, "EPERM");
	}
}

// WARNING: proof that nothing holds the pid (or, negative, the process group): a check that fails another way proves nothing, so this is not the opposite of isPidAlive.
export function isProvenGone(pid: number, probe: SignalProbe = process) {
	try {
		probe.kill(pid, 0);

		return false;
	} catch (error) {
		return hasErrorCode(error, "ESRCH");
	}
}
