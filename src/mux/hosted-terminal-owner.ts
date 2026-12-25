import { hostname } from "node:os";

const BACKGROUND_LABEL = "pi-subagents.background.v1";

const OWNER_LABEL = "pi-subagents.owner.v1";

const OWNER_VALUE = /^([1-9][0-9]*)@(.+)$/;

export const HOSTED_TERMINAL_FILTER = `${BACKGROUND_LABEL}=1`;

export type ProcessSignalProbe = Pick<NodeJS.Process, "kill">;

export function hostedOwnerLabels(owner = `${process.pid}@${hostname()}`) {
	return { [BACKGROUND_LABEL]: "1", [OWNER_LABEL]: owner };
}

// WARNING: herdr-core addresses a terminal of another machine as <machine>/<terminal>; its owner's pid says nothing here.
export function isLocalTerminal(address: string) {
	return !address.includes("/");
}

export function hostedTerminalOwner(labels: Readonly<Record<string, string | undefined>>) {
	return labels[BACKGROUND_LABEL] === "1" ? labels[OWNER_LABEL] : undefined;
}

export function isHostedOwnerGone(owner: string, probe: ProcessSignalProbe = process, host: string = hostname()) {
	const match = OWNER_VALUE.exec(owner);

	if (!match || match[2] !== host) return false;

	try {
		probe.kill(Number(match[1]), 0);

		return false;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "ESRCH";
	}
}
