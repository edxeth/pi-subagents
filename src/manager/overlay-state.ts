import type { ExtensionContext, Theme as PiTheme } from "@earendil-works/pi-coding-agent";
import type { DetailSection } from "./detail-section.ts";

export type ThemeTone = Parameters<PiTheme["fg"]>[0];

type ThemeBackground = Parameters<PiTheme["bg"]>[0];

export type Theme = {
	fg(tone: ThemeTone, text: string): string;
	bg(color: ThemeBackground, text: string): string;
	bold(text: string): string;
};

export type ListTabId = "running" | "completed" | "agents";

export type TabId = ListTabId | "orchestrator";

type ItemAction =
	| { kind: "kill"; kill: () => Promise<void> }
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
	| { kind: "confirm"; name: string; kill: () => Promise<void>; confirmed: boolean }
	| { kind: "editor"; item: OverlayItem; sessionFile: string | undefined }
	| { kind: "orchestrator-confirm"; targetMode: boolean; confirmed: boolean };

interface OrchestratorOverlayState {
	selectedIndex: number;
	scroll: number;
	error?: string;
}

export interface OverlayState {
	activeTab: TabId;
	selectedIndex: number;
	view: ViewState;
	items: OverlayItem[];
	scroll: number;
	orchestrator: OrchestratorOverlayState;
}

export type OverlayContext = Pick<ExtensionContext, "ui" | "cwd" | "sessionManager" | "isProjectTrusted">;
