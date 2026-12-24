export { exitStatusVar, isFishShell, isMuxAvailable, muxSetupHint, shellEscape } from "./mux/core.ts";

export { herdrAppRequiredMessage, isHerdrAppSetup } from "./mux/herdr-app-setup.ts";

export { herdrPlacementSetting, resolveHerdrPlacementPolicy } from "./mux/herdr-placement-policy.ts";

export {
	closeSurface,
	readScreen,
	readScreenAsync,
	sendCommand,
	sendShellCommand,
	sendShellCommandToNewSurface,
} from "./mux/io.ts";

export { consumeSubagentExitSignal, pollForExit } from "./mux/poll.ts";

export { createSurface } from "./mux/surfaces.ts";

export { releaseGroupedPlacement } from "./mux/herdr-core-placement.ts";
