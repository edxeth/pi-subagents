import { isFishShell, shellEscape } from "../../mux.ts";

interface InteractiveSentinelShellCommands {
	exitTrap: string;
	direct: string;
}

export function buildInteractiveSentinelShellCommands(doneSentinelFile: string) {
	const sentinelPath = shellEscape(doneSentinelFile);

	if (isFishShell()) {
		return {
			exitTrap: `set pi_subagent_status $status; if not test -f ${sentinelPath}; printf "__SUBAGENT_DONE_%s__\\n" "$pi_subagent_status" > ${sentinelPath}; end`,
			direct: `set pi_subagent_status $status; trap - EXIT; printf "__SUBAGENT_DONE_%s__\\n" "$pi_subagent_status" > ${sentinelPath}`,
		} satisfies InteractiveSentinelShellCommands;
	}

	return {
		exitTrap: `pi_subagent_status=$?; if [ ! -f ${sentinelPath} ]; then printf "__SUBAGENT_DONE_%s__\\n" "$pi_subagent_status" > ${sentinelPath}; fi`,
		direct: `pi_subagent_status=$?; trap - EXIT; printf "__SUBAGENT_DONE_%s__\\n" "$pi_subagent_status" > ${sentinelPath}`,
	} satisfies InteractiveSentinelShellCommands;
}
