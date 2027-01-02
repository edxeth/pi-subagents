import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, Editor, type EditorTheme, Key, matchesKey, type TUI } from "@earendil-works/pi-tui";
import { trustedAgentProjectCwd } from "../agents/project-agent-trust.ts";
import type { ChildRunRuntime } from "../launch/child-run-runtime.ts";
import { completedSubagentResults, runningSubagents } from "../child-run/state.ts";
import { isStopping } from "../child-run/stop-running.ts";
import { editorTakesKey } from "../keybindings/editor-key-use.ts";
import { pressesActionKey, shortcutKeyText } from "../keybindings/extension-keybindings.ts";
import { CHILD_SESSION_CONTROLLER, type OrchestratorController } from "../orchestrator/orchestrator-controller.ts";
import { createOrchestratorTab, type OrchestratorTab } from "../orchestrator/orchestrator-tab.ts";
import { type ResumeServiceRuntime, resumeSubagentSession } from "../resume/resume-service.ts";
import { feedNoteEditor, noteEditor } from "../operator-stop/note-editor.ts";
import { stopFormHints, stopFormKeyAction, stopFormLines, stopReason } from "../operator-stop/stop-form.ts";
import { LIST_TABS } from "./list-tabs.ts";
import type { ListTabId, OverlayItem, OverlayState, Theme, ViewState } from "./overlay-state.ts";
import { getMaxScroll, renderDetail } from "./render-detail.ts";
import { type FooterHint, renderFooter, renderHeader, type TabDef } from "./render-frame.ts";
import { fitLine } from "../text/overlay-rows.ts";
import { type ItemList, renderList, scrollToSelection } from "./render-list.ts";

export interface OverlayRuntime extends ResumeServiceRuntime, Pick<ChildRunRuntime, "wireSubagentSteerBack"> {
	pi: ExtensionAPI;
	orchestrator?: OrchestratorController;
}

export type SubagentsOverlayResult = {
	kind: "fresh-session";
	targetMode: boolean;
} | null;

interface OverlayView {
	hints: FooterHint[];
	handleInput(data: string): boolean;
	render(width: number, bodyHeight: number): string[];
}

type OpenView<Kind extends ViewState["kind"]> = Extract<ViewState, { kind: Kind }>;

const MAX_BODY_HEIGHT = 24;

const TAB_HINTS: FooterHint[] = [
	{ key: "↑↓", action: "navigate" },
	{ key: "←→", action: "tabs" },
];

const CLOSE_HINT: FooterHint = { key: "Esc", action: "close" };

export class SubagentsOverlay implements Component {
	private ctx: ExtensionContext;
	private done: (result: SubagentsOverlayResult) => void;
	private editor: Editor;
	private refreshTimer: ReturnType<typeof setInterval>;
	private runtime: OverlayRuntime;
	private theme: Theme;
	private tui: TUI;
	private readonly orchestratorTab: OrchestratorTab;
	private finished = false;
	private onlyStops = false;
	private state: OverlayState = {
		activeTab: "running",
		selectedIndex: 0,
		view: { kind: "list" },
		items: [],
		scroll: 0,
	};

	constructor(
		done: (result: SubagentsOverlayResult) => void,
		ctx: ExtensionContext,
		theme: Theme,
		runtime: OverlayRuntime,
		tui: TUI,
	) {
		this.done = done;
		this.ctx = ctx;
		this.theme = theme;
		this.runtime = runtime;
		this.tui = tui;
		this.orchestratorTab = createOrchestratorTab(
			runtime.orchestrator ?? CHILD_SESSION_CONTROLLER,
			ctx,
			theme,
			(targetMode) => this.finish({ kind: "fresh-session", targetMode }),
		);
		this.editor = new Editor(tui, createEditorTheme(theme), { paddingX: 1 });
		this.editor.onSubmit = this.submitResume.bind(this);
		runtime.startWidgetRefresh();
		this.refreshItems();
		this.refreshTimer = setInterval(() => {
			this.refreshItems();
			this.tui.requestRender();
		}, 1000);
	}

	dispose() {
		this.finish(null);
	}

	private finish(result: SubagentsOverlayResult) {
		if (this.finished) return;
		this.finished = true;
		clearInterval(this.refreshTimer);
		this.done(result);
	}

	// WARNING: the overlay's own controls and the focused message field take a key first; a configured agents.list.toggle key closes the overlay only when none of them used it.
	handleInput(data: string) {
		if (this.finished) return;

		if (!this.currentView().handleInput(data) && pressesActionKey(data, "agents.list.toggle")) {
			this.dispose();

			return;
		}

		this.tui.requestRender();
	}

	render(width: number) {
		const view = this.currentView();
		const { header, bodyHeight, footer } = this.frame(view, width);

		return [...header, ...view.render(width, bodyHeight), ...footer].map((line) => fitLine(line, width));
	}

	invalidate() {
		this.editor.invalidate();
	}

	private currentView() {
		const { view, activeTab } = this.state;

		let opened: OverlayView;

		switch (view.kind) {
			case "detail":
				opened = this.detailView(view);
				break;
			case "stop":
				opened = this.stopView(view);
				break;
			case "editor":
				opened = this.resumeEditorView(view);
				break;
			case "list":
				opened = activeTab === "orchestrator" ? this.orchestratorView() : this.listView(activeTab);
				break;
		}

		return opened;
	}

	private frame(view: OverlayView, width: number) {
		const header = renderHeader(this.state.activeTab, this.visibleTabs(), this.theme, width);
		const footer = renderFooter(view.hints, this.theme, width);
		const room = this.tui.terminal.rows - header.length - footer.length;

		return { header, footer, bodyHeight: Math.max(1, Math.min(MAX_BODY_HEIGHT, room)) };
	}

	private tabView(content: OverlayView) {
		return {
			hints: [...TAB_HINTS, ...content.hints, CLOSE_HINT],
			handleInput: (data) => this.handleTabInput(data) || content.handleInput(data),
			render: (width, bodyHeight) => content.render(width, bodyHeight),
		} satisfies OverlayView;
	}

	private handleTabInput(data: string) {
		if (matchesKey(data, Key.escape)) this.dispose();
		else if (matchesKey(data, Key.left)) this.switchTab(-1);
		else if (matchesKey(data, Key.right)) this.switchTab(1);
		else return false;

		return true;
	}

	private orchestratorView() {
		return this.orchestratorTab.confirmation() ?? this.tabView(this.orchestratorTab.actionList);
	}

	private listView(tab: ListTabId) {
		const item = this.state.items[this.state.selectedIndex];

		return this.tabView({
			hints: item ? [itemActionHint(item), { key: "Enter", action: "details" }] : [],
			handleInput: (data) => this.handleListInput(data) || (item !== undefined && this.handleItemInput(item, data)),
			render: (width, bodyHeight) => renderList(this.itemList(tab), this.theme, width, bodyHeight),
		});
	}

	private handleListInput(data: string) {
		if (matchesKey(data, Key.up)) this.select(this.state.selectedIndex - 1);
		else if (matchesKey(data, Key.down)) this.select(this.state.selectedIndex + 1);
		else return false;

		return true;
	}

	private handleItemInput(item: OverlayItem, data: string) {
		const { action } = item;

		if (matchesKey(data, Key.enter) || matchesKey(data, "i")) {
			this.state.view = { kind: "detail", item, scroll: 0 };
		} else if (action.kind === "kill" && matchesKey(data, "k")) {
			this.openStop(item);
		} else if (action.kind === "resume" && matchesKey(data, "m")) {
			this.editor.setText("");
			this.state.view = { kind: "editor", item, sessionFile: action.sessionFile };
		} else if (action.kind === "toggle" && matchesKey(data, Key.space)) {
			this.toggleAgent(action.toggle);
		} else {
			return false;
		}

		return true;
	}

	private toggleAgent(toggle: () => void) {
		try {
			toggle();
		} catch (err) {
			this.ctx.ui.notify(
				`Could not update the agent file: ${err instanceof Error ? err.message : String(err)}`,
				"error",
			);
		}

		this.refreshItems();
	}

	private detailView(view: OpenView<"detail">) {
		const close = shortcutKeyText("agents.list.toggle");

		return {
			hints: [
				{ key: "↑↓", action: "scroll" },
				{ key: "Esc", action: "back" },
				...(close === undefined ? [] : [{ key: close, action: "close" }]),
			],
			handleInput: (data) => {
				if (matchesKey(data, Key.escape)) this.state.view = { kind: "list" };
				else if (matchesKey(data, Key.down) || matchesKey(data, "j")) this.scrollDetail(view, 1);
				else if (matchesKey(data, Key.up) || matchesKey(data, "k")) this.scrollDetail(view, -1);
				else return false;

				return true;
			},
			render: (width, bodyHeight) => renderDetail(view.item, view.scroll, this.theme, width, bodyHeight),
		} satisfies OverlayView;
	}

	private scrollDetail(view: OpenView<"detail">, step: -1 | 1) {
		const { columns } = this.tui.terminal;
		const { bodyHeight } = this.frame(this.detailView(view), columns);
		const scroll = view.scroll + step;

		if (scroll < 0 || (step > 0 && scroll > getMaxScroll(view.item, this.theme, columns, bodyHeight))) return;
		this.state.view = { ...view, scroll };
	}

	private stopView(view: OpenView<"stop">) {
		return {
			hints: stopFormHints(view.asks),
			handleInput: (data) => {
				const action = stopFormKeyAction(view.asks, data);

				if (action === "cancel") this.leaveStop();
				else if (action === "wake") this.state.view = { ...view, wake: !view.wake };
				else if (action === "submit") this.submitStop(view);
				else if (action === "edit") feedNoteEditor(view.editor, data);

				return action !== undefined;
			},
			render: (width) => stopFormLines(view.name, view.asks, view, width, this.theme),
		} satisfies OverlayView;
	}

	private openStop(item: OverlayItem) {
		const { id, name, action } = item;
		const running = runningSubagents.get(id);

		if (action.kind !== "kill" || !running) return;

		if (isStopping(running)) {
			this.ctx.ui.notify(`${name} is already stopping.`, "info");

			return;
		}

		const { asks, kill } = action;
		this.state.view = { kind: "stop", id, name, asks, kill, editor: noteEditor(this.tui, this.theme), wake: true };
	}

	// WARNING: for a click on an agent's [x]: an overlay opened for one stop ends with that form, because the operator came from the panel, not from the list.
	openOnlyStop(id: string) {
		const item = this.state.items.find((listed) => listed.id === id);

		if (item) this.openStop(item);
		this.onlyStops = this.state.view.kind === "stop";
	}

	private leaveStop() {
		this.state.view = { kind: "list" };

		if (this.onlyStops) this.dispose();
	}

	private submitStop(view: OpenView<"stop">) {
		this.leaveStop();
		void view.kill(stopReason(view)).finally(() => {
			if (this.finished) return;
			this.refreshItems();
			this.tui.requestRender();
		});
	}

	private resumeEditorView(view: OpenView<"editor">) {
		return {
			hints: [
				{ key: "Enter", action: "send" },
				{ key: "Esc", action: "cancel" },
			],
			handleInput: (data) => {
				if (matchesKey(data, Key.escape)) this.state.view = { kind: "list" };
				else if (editorTakesKey(data)) this.editor.handleInput(data);
				else return false;

				return true;
			},
			render: (width) => [
				` ${this.theme.fg("accent", "▸")} Resume ${this.theme.bold(view.item.name)}`,
				`   ${this.theme.fg("muted", "Write a follow-up message. Enter sends, Esc cancels.")}`,
				"",
				...this.editor.render(Math.max(20, width - 4)).map((line) => `  ${this.theme.bg("selectedBg", line)}`),
				...(this.editor.getText() ? [] : [`  ${this.theme.fg("dim", "Message…")}`]),
			],
		} satisfies OverlayView;
	}

	private submitResume(message: string) {
		const { view } = this.state;

		if (!message.trim() || view.kind !== "editor") return;
		this.state.view = { kind: "list" };

		if (!view.sessionFile) {
			this.ctx.ui.notify("No session file.", "error");

			return;
		}

		void this.resume(view.item, view.sessionFile, message);
	}

	private async resume(item: OverlayItem, sessionFile: string, message: string) {
		try {
			const running = await resumeSubagentSession(
				{
					requestedBy: "operator",
					sessionFile,
					trustedProjectCwd: trustedAgentProjectCwd(this.ctx),
					hasUI: this.ctx.hasUI,
					task: message,
					name: item.name,
					agent: item.agent,
				},
				this.runtime,
			);

			this.runtime.wireSubagentSteerBack(this.runtime.pi, running, running.completionPromise);

			completedSubagentResults.delete(item.id);

			if (running.startWarning) this.ctx.ui.notify(`Resumed ${item.name}. Warning: ${running.startWarning}`, "warning");
			else this.ctx.ui.notify(`Resumed ${item.name}.`, "info");
			this.refreshItems();
		} catch (err) {
			this.ctx.ui.notify(`Failed: ${err instanceof Error ? err.message : String(err)}`, "error");
		} finally {
			this.tui.requestRender();
		}
	}

	private visibleTabs() {
		const tabs: TabDef[] = [
			{ id: "running", label: LIST_TABS.running.label },
			{ id: "completed", label: LIST_TABS.completed.label },
			{ id: "agents", label: LIST_TABS.agents.label },
		];

		const orchestrator = this.orchestratorTab.label();

		if (orchestrator) tabs.push({ id: "orchestrator", ...orchestrator });

		return tabs;
	}

	private switchTab(direction: -1 | 1) {
		const tabs = this.visibleTabs();
		const next = tabs[tabs.findIndex((tab) => tab.id === this.state.activeTab) + direction];

		if (!next) return;
		this.state.activeTab = next.id;
		this.state.selectedIndex = 0;
		this.state.scroll = 0;
		this.state.view = { kind: "list" };
		this.refreshItems();
	}

	private refreshItems() {
		const { activeTab } = this.state;
		this.state.items = activeTab === "orchestrator" ? [] : LIST_TABS[activeTab].items(this.ctx);
		this.select(this.state.selectedIndex);
		this.leaveEndedStop();
	}

	private leaveEndedStop() {
		const { view } = this.state;

		if (view.kind !== "stop" || runningSubagents.has(view.id)) return;
		this.leaveStop();
		this.ctx.ui.notify(`${view.name} already ended.`, "info");
	}

	private select(index: number) {
		const { state } = this;

		if (state.activeTab === "orchestrator") return;
		state.selectedIndex = Math.max(0, Math.min(index, state.items.length - 1));
		const { columns } = this.tui.terminal;
		const { bodyHeight } = this.frame(this.currentView(), columns);
		state.scroll = scrollToSelection(this.itemList(state.activeTab), columns, bodyHeight);
	}

	private itemList(tab: ListTabId) {
		const { items, selectedIndex, scroll } = this.state;

		return { tab: LIST_TABS[tab], items, selectedIndex, scroll } satisfies ItemList;
	}
}

function itemActionHint({ action }: OverlayItem) {
	let hint: FooterHint;

	if (action.kind === "kill") hint = { key: "k", action: "kill" };
	else if (action.kind === "resume") hint = { key: "m", action: "resume" };
	else hint = { key: "Space", action: action.enabled ? "disable" : "enable" };

	return hint;
}

function createEditorTheme(theme: Theme) {
	return {
		borderColor: (text) => theme.fg("accent", text),
		selectList: {
			description: (text) => theme.fg("muted", text),
			noMatch: (text) => theme.fg("warning", text),
			scrollInfo: (text) => theme.fg("dim", text),
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
		},
	} satisfies EditorTheme;
}
