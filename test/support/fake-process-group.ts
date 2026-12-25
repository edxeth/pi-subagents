import type { ProcessProbe } from "../../src/process/process-group-liveness.ts";
import type { ProcessTableReader } from "../../src/process/process-table.ts";

export const FAKE_GROUP_PID = 42_424_242;

export const ZOMBIES_ONLY_TABLE = ` ${FAKE_GROUP_PID} Z\n`;

export function errorWithCode(code: string) {
	return Object.assign(new Error(code), { code });
}

export function groupThatExists(exists: () => boolean) {
	const processProbe: ProcessProbe = {
		platform: "linux",
		kill() {
			if (!exists()) throw errorWithCode("ESRCH");

			return true;
		},
	};

	return processProbe;
}

export const GROUP_NEVER_ENDS = groupThatExists(() => true);

export function groupGoneAt(stopsAt: number) {
	return groupThatExists(() => Date.now() < stopsAt);
}

export const PS_IS_MISSING: ProcessTableReader = () => Promise.reject(errorWithCode("ENOENT"));
