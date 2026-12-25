import { Key, matchesKey } from "@earendil-works/pi-tui";
import type { OrchestratorContext, OrchestratorController } from "./orchestrator-controller.ts";
import { getOrchestratorGuardMessage } from "./orchestrator-guard.ts";
import {
	getOrchestratorActions,
	type OrchestratorTheme,
	renderOrchestrator,
	renderOrchestratorConfirmation,
} from "./orchestrator-view.ts";

interface FreshSessionConfirmation {
	targetMode: boolean;
	confirmed: boolean;
}

export type OrchestratorTab = ReturnType<typeof createOrchestratorTab>;

// WARNING: each view leaves the keys it does not use to the overlay around it: Esc and the arrows that switch tabs on the action list, none of them on the confirmation.
export function createOrchestratorTab(
	controller: OrchestratorController,
	ctx: OrchestratorContext,
	theme: OrchestratorTheme,
	startFreshSession: (targetMode: boolean) => void,
) {
	let selectedIndex = 0;
	let scroll = 0;
	let error: string | undefined;
	let confirmation: FreshSessionConfirmation | undefined;

	const actions = () => getOrchestratorActions(controller.getSnapshot(ctx));

	function select(index: number) {
		selectedIndex = Math.max(0, Math.min(actions().length - 1, index));
	}

	function activate() {
		const action = actions()[selectedIndex];

		if (!action || action.disabled) return;
		const { id, targetMode } = action;

		if (id === "session-fresh") confirmation = { targetMode, confirmed: false };
		else if (id === "session-toggle") error = controller.setMode(targetMode, ctx).error;
		else error = controller.saveGlobalDefault(targetMode, ctx).error;
	}

	function submit({ targetMode, confirmed }: FreshSessionConfirmation) {
		const blocked = confirmed ? getOrchestratorGuardMessage(controller.getSnapshot(ctx)) : undefined;

		if (confirmed && blocked === undefined) {
			startFreshSession(targetMode);

			return;
		}

		confirmation = undefined;

		if (blocked !== undefined) error = blocked;
	}

	return {
		label() {
			const { blockedReason, currentMode } = controller.getSnapshot(ctx);

			if (blockedReason === "child-session") return undefined;
			const mode = currentMode ? "On" : "Off";

			return { label: `Orchestrator: ${mode}`, shorterLabels: [`Orch. ${mode}`, mode] };
		},
		actionList: {
			hints: [{ key: "Enter", action: "select" }],
			handleInput(data: string) {
				if (matchesKey(data, Key.up)) select(selectedIndex - 1);
				else if (matchesKey(data, Key.down)) select(selectedIndex + 1);
				else if (matchesKey(data, Key.enter)) activate();
				else return false;

				return true;
			},
			render(width: number, bodyHeight: number) {
				const drawn = renderOrchestrator(
					controller.getSnapshot(ctx),
					selectedIndex,
					scroll,
					theme,
					width,
					bodyHeight,
					error,
				);

				scroll = drawn.scroll;

				return drawn.lines;
			},
		},
		confirmation() {
			const open = confirmation;

			if (!open) return undefined;

			const focus = (confirmed: boolean) => {
				confirmation = { ...open, confirmed };
			};

			return {
				hints: [
					{ key: "←→", action: "choose" },
					{ key: "Enter", action: "select" },
					{ key: "Esc", action: "cancel" },
				],
				handleInput(data: string) {
					if (matchesKey(data, Key.escape) || matchesKey(data, "n")) confirmation = undefined;
					else if (matchesKey(data, Key.left) || matchesKey(data, Key.up)) focus(false);
					else if (matchesKey(data, Key.right) || matchesKey(data, Key.down) || matchesKey(data, "y")) focus(true);
					else if (matchesKey(data, Key.enter)) submit(open);
					else return false;

					return true;
				},
				render: (width: number, bodyHeight: number) =>
					renderOrchestratorConfirmation(open.targetMode, open.confirmed, theme, width, bodyHeight),
			};
		},
	};
}
