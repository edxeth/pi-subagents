import { exitStatusVar, isFishShell, shellEscape } from "../../mux/core.ts";

interface InteractiveSentinelShellCommands {
	exitTrap: string;
	direct: string;
}

const PRINT_SENTINEL = `printf "__SUBAGENT_DONE_%s__\\n" "$pi_subagent_status"`;

const SENTINEL = /__SUBAGENT_DONE_(\d+)__/;

export function parseInteractiveSentinel(text: string) {
	const match = SENTINEL.exec(text);

	return match ? Number.parseInt(match[1], 10) : undefined;
}

export function buildInteractiveSentinelShellCommands(doneSentinelFile: string) {
	const sentinelPath = shellEscape(doneSentinelFile);
	const writeSentinel = `${PRINT_SENTINEL} > ${sentinelPath}`;
	const fish = isFishShell();
	const keepStatus = `${fish ? "set pi_subagent_status " : "pi_subagent_status="}${exitStatusVar()}`;

	const writeUnlessWritten = fish
		? `if not test -f ${sentinelPath}; ${writeSentinel}; end`
		: `if [ ! -f ${sentinelPath} ]; then ${writeSentinel}; fi`;

	return {
		exitTrap: `${keepStatus}; ${writeUnlessWritten}`,
		direct: `${keepStatus}; trap - EXIT; ${writeSentinel}`,
	} satisfies InteractiveSentinelShellCommands;
}
