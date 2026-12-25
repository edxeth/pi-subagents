import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey } from "@earendil-works/pi-tui";
import type { OrchestratorController } from "./orchestrator-controller.ts";
import { getOrchestratorGuardMessage } from "./orchestrator-guard.ts";
import { getOrchestratorActions } from "./orchestrator-view.ts";
import type { OverlayState } from "../manager/overlay-state.ts";

export interface OrchestratorInputHost {
	readonly state: OverlayState;
	readonly ctx: ExtensionContext;
	readonly orchestrator: OrchestratorController | undefined;
	close(): void;
	switchTab(direction: -1 | 1): void;
	finishWithFreshSession(targetMode: boolean): void;
}

export function getOrchestratorSnapshot(host: OrchestratorInputHost) {
	return host.orchestrator?.getSnapshot(host.ctx);
}

export function handleOrchestratorInput(host: OrchestratorInputHost, data: string) {
	if (matchesKey(data, Key.escape)) host.close();
	else if (matchesKey(data, Key.left)) host.switchTab(-1);
	else if (matchesKey(data, Key.right)) host.switchTab(1);
	else if (matchesKey(data, Key.up)) moveOrchestratorSelection(host, -1);
	else if (matchesKey(data, Key.down)) moveOrchestratorSelection(host, 1);
	else if (matchesKey(data, Key.enter)) activateOrchestratorAction(host);
	else return false;

	return true;
}

export function handleOrchestratorConfirmInput(host: OrchestratorInputHost, data: string) {
	const { view } = host.state;

	if (view.kind !== "orchestrator-confirm") return false;

	if (matchesKey(data, Key.escape) || matchesKey(data, "n")) host.state.view = { kind: "list" };
	else if (matchesKey(data, Key.left) || matchesKey(data, Key.up)) host.state.view = { ...view, confirmed: false };
	else if (matchesKey(data, Key.right) || matchesKey(data, Key.down) || matchesKey(data, "y"))
		host.state.view = { ...view, confirmed: true };
	else if (!matchesKey(data, Key.enter)) return false;
	else if (view.confirmed) startFreshSession(host, view.targetMode);
	else host.state.view = { kind: "list" };

	return true;
}

function startFreshSession(host: OrchestratorInputHost, targetMode: boolean) {
	const snapshot = getOrchestratorSnapshot(host);

	if (!snapshot) return;
	const blocked = getOrchestratorGuardMessage(snapshot);

	if (blocked === undefined) {
		host.finishWithFreshSession(targetMode);

		return;
	}

	host.state.view = { kind: "list" };
	host.state.orchestrator.error = blocked;
}

function moveOrchestratorSelection(host: OrchestratorInputHost, direction: -1 | 1) {
	const snapshot = getOrchestratorSnapshot(host);

	if (!snapshot) return;
	const maxIndex = getOrchestratorActions(snapshot).length - 1;
	const { orchestrator } = host.state;
	orchestrator.selectedIndex = Math.max(0, Math.min(maxIndex, orchestrator.selectedIndex + direction));
}

function activateOrchestratorAction(host: OrchestratorInputHost) {
	const controller = host.orchestrator;

	if (!controller) return;
	const action = getOrchestratorActions(controller.getSnapshot(host.ctx))[host.state.orchestrator.selectedIndex];

	if (!action || action.disabled) return;
	const { id, targetMode } = action;

	if (id === "session-fresh") {
		host.state.view = { kind: "orchestrator-confirm", targetMode, confirmed: false };

		return;
	}

	const result =
		id === "session-toggle"
			? controller.setMode(targetMode, host.ctx)
			: controller.saveGlobalDefault(targetMode, host.ctx);

	host.state.orchestrator.error = result.error;
}
