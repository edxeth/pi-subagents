export { exitStatusVar, isFishShell, isMuxAvailable, muxSetupHint, shellEscape } from "./mux/core.ts";

export { connectWorkReporter, type WorkReporter } from "./mux/herdr-core-work.ts";

export { herdrAppRequiredMessage, isHerdrAppSetup } from "./mux/herdr-app-setup.ts";

export { herdrPlacementSetting, resolveHerdrPlacementPolicy } from "./mux/herdr-placement-policy.ts";

export { buildInteractiveSentinelShellCommands } from "./mux/interactive-sentinel.ts";

export { closeSurface, sendShellCommand, sendShellCommandToNewSurface } from "./mux/io.ts";

export { consumeSubagentExitSignal } from "./session/exit-sidecar.ts";

export { pollForExit } from "./mux/poll.ts";

export { createSurface, releaseGroupedPlacement } from "./mux/herdr-core-placement.ts";
