/**
 * Whether a process with this id exists. A permission error still means that it exists: only a process this user
 * may not signal answers that way. A missing, zero or negative id names no process: `kill(0, 0)` and `kill(-1, 0)`
 * probe process groups and usually succeed.
 */
export function isPidAlive(pid: number | null | undefined): boolean {
	if (!pid || pid <= 0) return false;

	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}
