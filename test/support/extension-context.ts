import type {
	BeforeAgentStartEvent,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	ExtensionUIContext,
	Theme,
} from "@earendil-works/pi-coding-agent";
import type { SubagentsOverlayResult } from "../../src/manager/subagents-overlay.ts";
import { ModelRegistry, SessionManager } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager as TuiKeybindingsManager, type Component, type TUI } from "@earendil-works/pi-tui";
import { createIsolatedModelRuntime } from "./model-runtime.ts";
import { FixtureTui } from "./tui-stub.ts";
import { rendererTheme } from "./theme.ts";

type NotifyType = Parameters<ExtensionUIContext["notify"]>[1];

type WidgetContent = Parameters<ExtensionUIContext["setWidget"]>[1];

type WidgetOptions = Parameters<ExtensionUIContext["setWidget"]>[2];

type CustomFactory = Parameters<ExtensionUIContext["custom"]>[0];

type CustomFactoryOf<T> = (
	tui: TUI,
	theme: Theme,
	keybindings: Parameters<CustomFactory>[2],
	done: (result: T) => void,
) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>;

type CustomOptions = Parameters<ExtensionUIContext["custom"]>[1];

type CustomWidgetFactory = (tui: TUI, theme: Theme) => Component & { dispose?(): void };

export interface RecordingUi extends ExtensionUIContext {
	notifications: Array<{ message: string; type?: NotifyType }>;

	statuses: Array<{ key: string; text: string | undefined }>;

	widgets: Array<{ key: string; content: WidgetContent; options?: WidgetOptions }>;

	customRequests: Array<{ factory: CustomFactory; options?: CustomOptions }>;

	titles: string[];
}

export type RecordingUiOverrides = Partial<
	Pick<
		ExtensionUIContext,
		"select" | "confirm" | "input" | "editor" | "custom" | "notify" | "setStatus" | "onTerminalInput"
	>
> & {
	theme?: Theme;
};

class RecordingUiController implements RecordingUi {
	readonly notifications: Array<{ message: string; type?: NotifyType }> = [];

	readonly statuses: Array<{ key: string; text: string | undefined }> = [];

	readonly widgets: Array<{ key: string; content: WidgetContent; options?: WidgetOptions }> = [];

	readonly customRequests: Array<{ factory: CustomFactory; options?: CustomOptions }> = [];

	readonly titles: string[] = [];

	private readonly overrides: RecordingUiOverrides;

	constructor(overrides: RecordingUiOverrides = {}) {
		this.overrides = overrides;
	}

	select(title: string, options: string[], opts?: Parameters<ExtensionUIContext["select"]>[2]) {
		return this.overrides.select ? this.overrides.select(title, options, opts) : Promise.resolve(undefined);
	}

	confirm(title: string, message: string, opts?: Parameters<ExtensionUIContext["confirm"]>[2]) {
		return this.overrides.confirm ? this.overrides.confirm(title, message, opts) : Promise.resolve(true);
	}

	input(title: string, placeholder?: string, opts?: Parameters<ExtensionUIContext["input"]>[2]) {
		return this.overrides.input ? this.overrides.input(title, placeholder, opts) : Promise.resolve("test message");
	}

	notify(message: string, type?: NotifyType) {
		if (this.overrides.notify) {
			this.overrides.notify(message, type);

			return;
		}

		this.notifications.push({ message, type });
	}

	onTerminalInput(handler: Parameters<ExtensionUIContext["onTerminalInput"]>[0]) {
		return this.overrides.onTerminalInput ? this.overrides.onTerminalInput(handler) : () => {};
	}

	setStatus(key: string, text: string | undefined) {
		if (this.overrides.setStatus) {
			this.overrides.setStatus(key, text);

			return;
		}

		this.statuses.push({ key, text });
	}

	setWorkingMessage(_message?: string) {}

	setWorkingVisible(_visible: boolean) {}

	setWorkingIndicator(_options?: Parameters<ExtensionUIContext["setWorkingIndicator"]>[0]) {}

	setHiddenThinkingLabel(_label?: string) {}

	setWidget(key: string, content: string[] | undefined, options?: WidgetOptions): void;
	setWidget(key: string, content: CustomWidgetFactory | undefined, options?: WidgetOptions): void;
	setWidget(key: string, content: never, options?: WidgetOptions) {
		const value: WidgetContent = content;
		this.widgets.push({ key, content: value, options });
	}

	setFooter(_factory: Parameters<ExtensionUIContext["setFooter"]>[0]) {}

	setHeader(_factory: Parameters<ExtensionUIContext["setHeader"]>[0]) {}

	setTitle(title: string) {
		this.titles.push(title);
	}

	custom<T>(factory: CustomFactoryOf<T>, options?: CustomOptions) {
		this.customRequests.push({ factory, options });

		if (this.overrides.custom) return this.overrides.custom<T>(factory, options);

		return new Promise<T>(() => {});
	}

	pasteToEditor(_text: string) {}

	setEditorText(_text: string) {}

	getEditorText() {
		return "";
	}

	editor(title: string, prefill?: string) {
		return this.overrides.editor ? this.overrides.editor(title, prefill) : Promise.resolve(undefined);
	}

	addAutocompleteProvider(_factory: Parameters<ExtensionUIContext["addAutocompleteProvider"]>[0]) {}

	setEditorComponent(_factory: Parameters<ExtensionUIContext["setEditorComponent"]>[0]) {}

	getEditorComponent() {
		return undefined;
	}

	get theme() {
		if (this.overrides.theme) return this.overrides.theme;

		throw new Error("theme is not available on the recording UI");
	}

	getAllThemes() {
		return [];
	}

	getTheme(_name: string) {
		return undefined;
	}

	setTheme(_theme: string | Theme) {
		return { success: false };
	}

	getToolsExpanded() {
		return false;
	}

	setToolsExpanded(_expanded: boolean) {}
}

export function recordingUi(overrides: RecordingUiOverrides = {}) {
	return new RecordingUiController(overrides);
}

const sharedModelRegistry = new ModelRegistry(await createIsolatedModelRuntime());

export type ExtensionContextOverrides = Partial<Omit<ExtensionContext, "ui">> & {
	ui?: RecordingUi;
	liveSignal?: () => AbortSignal | undefined;
	liveCwd?: () => string;
};

export function extensionContext(overrides: ExtensionContextOverrides = {}) {
	const { liveSignal, liveCwd } = overrides;

	return {
		ui: overrides.ui ?? recordingUi(),
		mode: overrides.mode ?? "tui",
		hasUI: overrides.hasUI ?? true,
		get cwd() {
			return liveCwd ? liveCwd() : (overrides.cwd ?? "/parent");
		},
		sessionManager: overrides.sessionManager ?? SessionManager.inMemory(),
		modelRegistry: overrides.modelRegistry ?? sharedModelRegistry,
		model: overrides.model,
		scopedModels: overrides.scopedModels ?? [],
		isIdle: overrides.isIdle ?? (() => true),
		isProjectTrusted: overrides.isProjectTrusted ?? (() => false),
		get signal() {
			return liveSignal ? liveSignal() : overrides.signal;
		},
		abort: overrides.abort ?? (() => {}),
		hasPendingMessages: overrides.hasPendingMessages ?? (() => false),
		shutdown: overrides.shutdown ?? (() => {}),
		getContextUsage: overrides.getContextUsage ?? (() => undefined),
		compact: overrides.compact ?? (() => {}),
		getSystemPrompt: overrides.getSystemPrompt ?? (() => "base prompt"),
	};
}

export type CommandContextOverrides = ExtensionContextOverrides &
	Partial<Omit<ExtensionCommandContext, keyof ExtensionContext>>;

export function commandContext(overrides: CommandContextOverrides = {}) {
	return Object.assign(extensionContext(overrides), {
		getSystemPromptOptions: overrides.getSystemPromptOptions ?? (() => ({ cwd: "/parent" })),
		waitForIdle: overrides.waitForIdle ?? (async () => {}),
		newSession: overrides.newSession ?? (async () => ({ cancelled: true })),
		fork: overrides.fork ?? (async () => ({ cancelled: true })),
		navigateTree: overrides.navigateTree ?? (async () => ({ cancelled: true })),
		switchSession: overrides.switchSession ?? (async () => ({ cancelled: true })),
		reload: overrides.reload ?? (async () => {}),
	});
}

export type ToolContextOverrides = ExtensionContextOverrides &
	Partial<Pick<ExtensionToolContext, "executeTool">> & { tools?: ExtensionToolContext["tools"] };

export function toolContext(overrides: ToolContextOverrides = {}) {
	return Object.assign(extensionContext(overrides), {
		tools: overrides.tools ?? [],
		executeTool:
			overrides.executeTool ??
			(async () => {
				throw new Error("executeTool is not available on the tool context fixture");
			}),
	});
}

export function runStartEvent(cwd: string) {
	return {
		type: "before_agent_start",
		messageType: "user",
		prompt: "",
		systemPrompt: "",
		systemPromptOptions: {
			cwd,
			selectedTools: [],
			hiddenTools: [],
			toolSnippets: {},
			toolGuidelines: {},
			promptGuidelines: [],
			sections: {},
			contextFiles: [],
			skills: [],
			appendSystemPrompt: "",
		},
	} satisfies BeforeAgentStartEvent;
}

export function customResolving(result: SubagentsOverlayResult) {
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: the override never runs the factory's done callback that binds T, so no value fits the generic Promise<T>; tests use it only where T is SubagentsOverlayResult
	return (async () => result as never) satisfies ExtensionUIContext["custom"];
}

export function customMounted(results: unknown[]) {
	const tui = new FixtureTui(80, 24);
	const theme = rendererTheme();
	const keybindings = new TuiKeybindingsManager({});
	let mounted: (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }> | undefined;

	const custom = <T>(factory: CustomFactoryOf<T>) =>
		new Promise<T>((resolve) => {
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: the SDK keybindings manager class is nominal and unconstructible in tests; the mounted subagents view ignores the handle
			mounted = factory(tui, theme, keybindings as Parameters<typeof factory>[2], (result) => {
				results.push(result);
				resolve(result);
			});
		});

	return Object.assign(custom, {
		dispose() {
			void Promise.resolve(mounted).then((component) => component?.dispose?.());
		},
	}) satisfies ExtensionUIContext["custom"] & { dispose(): void };
}
