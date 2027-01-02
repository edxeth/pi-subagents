import type { ExtensionContext, Theme as PiTheme } from "@earendil-works/pi-coding-agent";
import type { StopAsks, StopForm } from "../operator-stop/stop-form.ts";
import type { OperatorStop } from "../types.ts";
import type { DetailSection } from "./detail-section.ts";

export type ThemeTone = Parameters<PiTheme["fg"]>[0];

export type Theme = Pick<PiTheme, "fg" | "bg" | "bold">;

export type ListTabId = "running" | "completed" | "agents";

export type TabId = ListTabId | "orchestrator";

type ItemAction =
	| { kind: "kill"; asks: StopAsks; kill: (reason: OperatorStop) => Promise<void> }
	| { kind: "resume"; sessionFile: string | undefined }
	| { kind: "toggle"; enabled: boolean; toggle: () => void };

export interface OverlayItem {
	id: string;
	icon: string;
	iconColor: ThemeTone;
	name: string;
	agent?: string;
	modelRef?: string;
	status?: string;
	stats: string[];
	activity: string;
	activityElapsed?: string;
	detailSections: DetailSection[];
	action: ItemAction;
}

// WARNING: a view holds what it was opened for, never a list index: the list reloads every second and its rows move.
export type ViewState =
	| { kind: "list" }
	| { kind: "detail"; item: OverlayItem; scroll: number }
	| ({ kind: "stop"; id: string; name: string } & StopForm & Omit<Extract<ItemAction, { kind: "kill" }>, "kind">)
	| { kind: "editor"; item: OverlayItem; sessionFile: string | undefined };

export interface OverlayState {
	activeTab: TabId;
	selectedIndex: number;
	view: ViewState;
	items: OverlayItem[];
	scroll: number;
}

export type OverlayContext = Pick<ExtensionContext, "ui" | "cwd" | "sessionManager" | "isProjectTrusted">;
