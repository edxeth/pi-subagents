export {
	exitStatusVar,
	getMuxBackend,
	isCmuxAvailable,
	isFishShell,
	isHerdrAvailable,
	isMuxAvailable,
	isTmuxAvailable,
	isZellijAvailable,
	muxSetupHint,
	shellEscape,
} from "./mux/core.ts";

export { resolveHerdrPlacementPolicy } from "./mux/herdr-surfaces.ts";

export {
	closeSurface,
	readScreen,
	readScreenAsync,
	sendCommand,
	sendShellCommand,
	sendShellCommandToNewSurface,
} from "./mux/io.ts";

export { consumeSubagentExitSignal, pollForExit } from "./mux/poll.ts";

export {
	createSurface,
	createSurfaceSplit,
	renameCurrentTab,
	renameWorkspace,
	titlesOwnTerminal,
} from "./mux/surfaces.ts";

export { resolveZellijPlacementPolicy } from "./mux/zellij-placement.ts";
