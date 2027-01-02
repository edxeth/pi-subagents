import type { ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { Socket } from "node:net";
import { basename, isAbsolute } from "node:path";
import { JOB_STOP_ESCALATION_MS, type ProcessTools } from "./background-job-group.ts";

const MS_PER_SECOND = 1000;

// WARNING: group 0 is the guard's own group, so these signals reach the job's group and no other, whatever became of its leader. A line on stdin releases the guard; end of file means that Pi is gone.
const GUARD_SCRIPT = [
	"read order && exit",
	"kill -s TERM 0",
	"PATH=$PATH:/usr/bin:/bin",
	`sleep ${JOB_STOP_ESCALATION_MS / MS_PER_SECOND}`,
	"kill -s KILL 0",
].join("; ");

// WARNING: runs as the job's process until its last line, whose exec makes that process the job's shell: pid, exit code and signal are the command's own. The guard is a grandchild, so the command has no child it did not start; it ignores the signals that a stop or a script's `kill 0` sends to the group, and holds neither the log nor the working directory. Posix mode is off again before the exec, because an exported SHELLOPTS hands it on.
const LAUNCH_SCRIPT = [
	"(trap '' HUP INT QUIT TERM PIPE ALRM USR1 USR2; cd /",
	'/bin/sh -c "$1" pi-job-guard <&3 >/dev/null 2>&1 3<&- &',
	"echo $! >&3) || exit 126",
	"exec 3<&-",
	'[ -z "$BASH_VERSION" ] || set +o posix',
	"shift",
	'exec "$@"',
].join("\n");

const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface JobShell {
	shell: string;
	args: readonly string[];
	command: string;
	env: NodeJS.ProcessEnv;
}

function canRun(shell: string) {
	if (!isAbsolute(shell)) return true;

	try {
		accessSync(shell, constants.X_OK);

		return true;
	} catch {
		return false;
	}
}

// WARNING: dash drops variables whose names no shell can hold (exported bash functions, npm's `npm_config_//host/:key`). Bash keeps them, so a bash job is launched by its own bash and its values never show in an argument list; any other shell gets them back from env. An exported SHELLOPTS goes around the launching bash: macOS's bash 3.2 in posix mode complains about it into the job's log.
function launcherOf({ shell, env }: JobShell) {
	if (basename(shell) === "bash") {
		const { SHELLOPTS, ...launchEnv } = env;
		const restore = SHELLOPTS === undefined ? [] : ["/usr/bin/env", `SHELLOPTS=${SHELLOPTS}`];

		return { file: shell, flags: ["--posix"], restore, env: launchEnv };
	}

	const unholdable = Object.entries(env).flatMap(([name, value]) =>
		value === undefined || SHELL_NAME.test(name) ? [] : [`${name}=${value}`],
	);

	const restore = unholdable.length === 0 ? [] : ["/usr/bin/env", ...unholdable];

	return { file: "/bin/sh", flags: [], restore, env };
}

// WARNING: the spawn needs `detached` and a pipe as descriptor 3. A shell that cannot run is spawned as it is, so that the spawn itself fails with the reason.
export function guardedCommand(shell: JobShell) {
	const command = [...shell.args, shell.command];

	if (!canRun(shell.shell)) return { file: shell.shell, args: command, env: shell.env };
	const { file, flags, restore, env } = launcherOf(shell);

	return {
		file,
		args: [...flags, "-c", LAUNCH_SCRIPT, "pi-job", GUARD_SCRIPT, ...restore, shell.shell, ...command],
		env,
	};
}

export interface JobGuard {
	// WARNING: undefined once the guard is known gone without having named itself.
	pid: Promise<number | undefined>;
	// WARNING: true while the guard's end of the pipe is open: then a member of the group lives, so the group id is still the job's.
	holdsGroup: () => boolean;
	release: () => void;
}

export function watchJobGuard(pipe: ChildProcess["stdio"][3]) {
	if (!(pipe instanceof Socket)) throw new Error("background job: the guard's pipe is missing after the spawn");
	let open = true;
	let named = "";

	const pid = new Promise<number | undefined>((resolve) => {
		pipe.on("data", (chunk: Buffer) => {
			named += chunk.toString("latin1");

			if (!named.includes("\n")) return;
			resolve(Number(named));
			// WARNING: referenced until here, so that a `pi -p` whose command has ended waits for the exit scan; from here on a guard never keeps Pi running.
			pipe.unref();
		});

		const gone = () => {
			open = false;
			resolve(undefined);
		};

		pipe.on("end", gone);
		pipe.on("close", gone);
		// WARNING: a write to a guard that was killed fails; its close follows and says so.
		pipe.on("error", gone);
	});

	return {
		pid,
		holdsGroup: () => open,
		release: () => {
			if (!open) return;
			open = false;
			pipe.end("\n");
		},
	} satisfies JobGuard;
}

export function toolsBeyondGuard({ inspector, readRows }: ProcessTools, guardPid: number | undefined) {
	return {
		inspector: { ...inspector, mayHaveLiveMembers: (pid) => inspector.mayHaveLiveMembers(pid, guardPid) },
		readRows: async () => (await readRows())?.filter((row) => row.pid !== guardPid),
	} satisfies ProcessTools;
}
