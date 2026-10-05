import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey } from "@earendil-works/pi-tui";
import type { OrchestratorController, OrchestratorSnapshot } from "../../runtime/orchestrator-controller.ts";
import {
	getOrchestratorActions,
	type OrchestratorAction,
	getOrchestratorGuardMessage,
	keepOrchestratorSelectionVisible,
} from "./orchestrator-view.ts";
import type { OverlayState } from "./render-types.ts";

/** The result shape the controller's setMode and saveGlobalDefault return. */
type OrchestratorOperationResult = ReturnType<OrchestratorController["setMode"]>;

/** What the orchestrator tab needs from the overlay controller that owns it. */
export interface OrchestratorInputHost {
	/** The controller's live state object; handlers mutate it in place. */
	readonly state: OverlayState;
	readonly ctx: ExtensionContext;
	readonly orchestrator: OrchestratorController | undefined;
	columns(): number;
	bodyHeight(width: number): number;
	close(): void;
	switchTab(direction: -1 | 1): void;
	finishWithFreshSession(targetMode: boolean): void;
}

export function getOrchestratorSnapshot(host: OrchestratorInputHost) {
	return host.orchestrator?.getSnapshot(host.ctx);
}

function keepSelectionVisible(
	host: OrchestratorInputHost,
	snapshot: NonNullable<ReturnType<typeof getOrchestratorSnapshot>>,
): void {
	const columns = host.columns();
	host.state.orchestrator.scroll = keepOrchestratorSelectionVisible(
		snapshot,
		host.state.orchestrator.selectedIndex,
		host.state.orchestrator.scroll,
		columns,
		host.bodyHeight(columns),
		host.state.orchestrator.error,
	);
}

export function handleOrchestratorInput(host: OrchestratorInputHost, data: string): void {
	if (matchesKey(data, Key.escape)) {
		host.close();

		return;
	}

	if (matchesKey(data, Key.left)) {
		host.switchTab(-1);

		return;
	}

	if (matchesKey(data, Key.right)) {
		host.switchTab(1);

		return;
	}

	if (matchesKey(data, Key.up)) {
		moveOrchestratorSelection(host, -1);

		return;
	}

	if (matchesKey(data, Key.down)) {
		moveOrchestratorSelection(host, 1);

		return;
	}

	if (matchesKey(data, Key.enter)) activateOrchestratorAction(host);
}

/** What a key press asks the fresh-session confirmation to do; undefined keys are ignored. */
type FreshConfirmKeyAction = "cancel" | "focus-no" | "focus-yes" | "submit";

function isFreshConfirmCancelKey(data: string): boolean {
	return matchesKey(data, Key.escape) || matchesKey(data, "n");
}

function freshConfirmKeyAction(data: string): FreshConfirmKeyAction | undefined {
	if (isFreshConfirmCancelKey(data)) return "cancel";

	if (matchesKey(data, Key.left) || matchesKey(data, Key.up)) return "focus-no";

	if (matchesKey(data, Key.right) || matchesKey(data, Key.down) || matchesKey(data, "y")) return "focus-yes";

	if (!matchesKey(data, Key.enter)) return undefined;

	return "submit";
}

/** Re-check guards at submit time, then hand the session replacement to the host. */
function confirmFreshOrchestratorSession(host: OrchestratorInputHost, targetMode: boolean): void {
	const snapshot = getOrchestratorSnapshot(host);

	if (!snapshot) {
		host.state.view = { kind: "list" };
		host.state.orchestrator.error = "Orchestrator controls are unavailable in this session.";

		return;
	}

	if (snapshot.blockedReason) {
		host.state.view = { kind: "list" };
		host.state.orchestrator.error = getOrchestratorGuardMessage(snapshot);

		return;
	}

	host.finishWithFreshSession(targetMode);
}

export function handleOrchestratorConfirmInput(host: OrchestratorInputHost, data: string): void {
	if (host.state.view.kind !== "orchestrator-confirm") return;

	const action = freshConfirmKeyAction(data);

	if (action === "submit") {
		// Enter submits only once " Start " is focused; before that it cancels
		// back to the list, matching the explicit Cancel default.
		if (!host.state.view.confirmed) {
			host.state.view = { kind: "list" };

			return;
		}

		confirmFreshOrchestratorSession(host, host.state.view.targetMode);

		return;
	}

	if (action === "focus-no") {
		host.state.view = { ...host.state.view, confirmed: false };

		return;
	}

	if (action === "focus-yes") {
		host.state.view = { ...host.state.view, confirmed: true };

		return;
	}

	if (action === "cancel") host.state.view = { kind: "list" };
}

function moveOrchestratorSelection(host: OrchestratorInputHost, direction: -1 | 1): void {
	const snapshot = getOrchestratorSnapshot(host);

	if (!snapshot) return;
	const maxIndex = Math.max(0, getOrchestratorActions(snapshot).length - 1);
	host.state.orchestrator.selectedIndex = Math.max(
		0,
		Math.min(maxIndex, host.state.orchestrator.selectedIndex + direction),
	);
	keepSelectionVisible(host, snapshot);
}

/** The controller call the activated action asks for, or undefined with no controller. */
function orchestratorActionResult(
	host: OrchestratorInputHost,
	controller: OrchestratorController,
	snapshot: OrchestratorSnapshot,
	action: OrchestratorAction,
): ReturnType<OrchestratorController["setMode"]> {
	return action.id === "session-toggle"
		? controller.setMode(action.targetMode === true, host.ctx)
		: controller.saveGlobalDefault(!snapshot.savedGlobalDefault, host.ctx);
}

/** Why an action failed, or undefined when it succeeded. */
function orchestratorActionError(result: OrchestratorOperationResult): string | undefined {
	if (result.ok) return undefined;

	return result.error ?? getOrchestratorGuardMessage(result.snapshot) ?? "The orchestrator setting was not changed.";
}

function activateOrchestratorAction(host: OrchestratorInputHost): void {
	const controller = host.orchestrator;
	const snapshot = getOrchestratorSnapshot(host);

	if (!controller || !snapshot) return;
	const action = getOrchestratorActions(snapshot)[host.state.orchestrator.selectedIndex];

	if (!action || action.disabled) return;

	if (action.id === "session-fresh") {
		host.state.view = {
			kind: "orchestrator-confirm",
			targetMode: action.targetMode === true,
			confirmed: false,
		};

		return;
	}

	const result = orchestratorActionResult(host, controller, snapshot, action);

	host.state.orchestrator.error = orchestratorActionError(result);
	keepSelectionVisible(host, result.snapshot);
}
