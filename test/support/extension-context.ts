import type {
	BeforeAgentStartEvent,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	ExtensionUIContext,
	Theme,
} from "@earendil-works/pi-coding-agent";
import type { SubagentsOverlayResult } from "../../src/tools/overlay/index.ts";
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

/** What the recording UI captured, per method the code under test drives. */
export interface RecordingUi extends ExtensionUIContext {
	/** Notifications shown via `notify`, in order. */
	notifications: Array<{ message: string; type?: NotifyType }>;

	/** Footer status lines set via `setStatus`, in order. */
	statuses: Array<{ key: string; text: string | undefined }>;

	/** Widgets set via `setWidget`, in order. */
	widgets: Array<{ key: string; content: WidgetContent; options?: WidgetOptions }>;

	/** Custom-component requests: the factory plus the options it was given. */
	customRequests: Array<{ factory: CustomFactory; options?: CustomOptions }>;

	/** Terminal titles set via `setTitle`, in order. */
	titles: string[];
}

/** Method overrides for the recording UI; every other member keeps its neutral behavior. */
export type RecordingUiOverrides = Partial<
	Pick<
		ExtensionUIContext,
		"select" | "confirm" | "input" | "editor" | "custom" | "notify" | "setStatus" | "onTerminalInput"
	>
> & {
	/** Theme handed back from `get theme()`. Without it the theme access throws, as before. */
	theme?: Theme;
};

/**
 * A typed `ExtensionUIContext` that records notifications, status lines,
 * widgets, and custom-component requests. Unused dialog methods return their
 * neutral answer; unused editor and theme facilities throw so accidental
 * dependence fails the test loudly.
 */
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

	select(
		title: string,
		options: string[],
		opts?: Parameters<ExtensionUIContext["select"]>[2],
	): Promise<string | undefined> {
		return this.overrides.select ? this.overrides.select(title, options, opts) : Promise.resolve(undefined);
	}

	confirm(title: string, message: string, opts?: Parameters<ExtensionUIContext["confirm"]>[2]): Promise<boolean> {
		return this.overrides.confirm ? this.overrides.confirm(title, message, opts) : Promise.resolve(true);
	}

	input(
		title: string,
		placeholder?: string,
		opts?: Parameters<ExtensionUIContext["input"]>[2],
	): Promise<string | undefined> {
		return this.overrides.input ? this.overrides.input(title, placeholder, opts) : Promise.resolve("test message");
	}

	notify(message: string, type?: NotifyType): void {
		if (this.overrides.notify) {
			this.overrides.notify(message, type);

			return;
		}

		this.notifications.push({ message, type });
	}

	onTerminalInput(handler: Parameters<ExtensionUIContext["onTerminalInput"]>[0]): () => void {
		return this.overrides.onTerminalInput ? this.overrides.onTerminalInput(handler) : () => {};
	}

	setStatus(key: string, text: string | undefined): void {
		if (this.overrides.setStatus) {
			this.overrides.setStatus(key, text);

			return;
		}

		this.statuses.push({ key, text });
	}

	setWorkingMessage(_message?: string): void {}

	setWorkingVisible(_visible: boolean): void {}

	setWorkingIndicator(_options?: Parameters<ExtensionUIContext["setWorkingIndicator"]>[0]): void {}

	setHiddenThinkingLabel(_label?: string): void {}

	setWidget(key: string, content: string[] | undefined, options?: WidgetOptions): void;
	setWidget(key: string, content: CustomWidgetFactory | undefined, options?: WidgetOptions): void;
	setWidget(key: string, content: never, options?: WidgetOptions): void {
		const value: WidgetContent = content;
		this.widgets.push({ key, content: value, options });
	}

	setFooter(_factory: Parameters<ExtensionUIContext["setFooter"]>[0]): void {}

	setHeader(_factory: Parameters<ExtensionUIContext["setHeader"]>[0]): void {}

	setTitle(title: string): void {
		this.titles.push(title);
	}

	custom<T>(factory: CustomFactoryOf<T>, options?: CustomOptions): Promise<T> {
		this.customRequests.push({ factory, options });

		if (this.overrides.custom) return this.overrides.custom<T>(factory, options);

		return new Promise<T>(() => {});
	}

	pasteToEditor(_text: string): void {}

	setEditorText(_text: string): void {}

	getEditorText(): string {
		return "";
	}

	editor(title: string, prefill?: string): Promise<string | undefined> {
		return this.overrides.editor ? this.overrides.editor(title, prefill) : Promise.resolve(undefined);
	}

	addAutocompleteProvider(_factory: Parameters<ExtensionUIContext["addAutocompleteProvider"]>[0]): void {}

	setEditorComponent(_factory: Parameters<ExtensionUIContext["setEditorComponent"]>[0]): void {}

	getEditorComponent(): ReturnType<ExtensionUIContext["getEditorComponent"]> {
		return undefined;
	}

	get theme(): Theme {
		if (this.overrides.theme) return this.overrides.theme;

		throw new Error("theme is not available on the recording UI");
	}

	getAllThemes(): Array<{ name: string; path: string | undefined }> {
		return [];
	}

	getTheme(_name: string): ReturnType<ExtensionUIContext["getTheme"]> {
		return undefined;
	}

	setTheme(_theme: string | Theme): ReturnType<ExtensionUIContext["setTheme"]> {
		return { success: false };
	}

	getToolsExpanded(): boolean {
		return false;
	}

	setToolsExpanded(_expanded: boolean): void {}
}

export function recordingUi(overrides: RecordingUiOverrides = {}): RecordingUi {
	return new RecordingUiController(overrides);
}

// A real registry keeps the context fixtures cast-free: the SDK ModelRegistry
// class is nominal, so no structural fixture can stand in for it. Creation is
// offline, isolated from the developer's auth and models, and happens once per test process.
const sharedModelRegistry = new ModelRegistry(await createIsolatedModelRuntime());

/** Neutral `ExtensionContext` members a test can override wholesale. */
export type ExtensionContextOverrides = Partial<Omit<ExtensionContext, "ui">> & { ui?: RecordingUi };

/**
 * An `ExtensionContext` fixture: a real in-memory session manager, a real
 * model registry, and a recording UI, with neutral runtime answers everywhere
 * else. Members a test does not care about stay inert.
 */
export function extensionContext(overrides: ExtensionContextOverrides = {}): ExtensionContext & { ui: RecordingUi } {
	return {
		ui: overrides.ui ?? recordingUi(),
		mode: overrides.mode ?? "tui",
		hasUI: overrides.hasUI ?? true,
		cwd: overrides.cwd ?? "/parent",
		sessionManager: overrides.sessionManager ?? SessionManager.inMemory(),
		modelRegistry: overrides.modelRegistry ?? sharedModelRegistry,
		model: overrides.model,
		scopedModels: overrides.scopedModels ?? [],
		isIdle: overrides.isIdle ?? (() => true),
		isProjectTrusted: overrides.isProjectTrusted ?? (() => true),
		signal: overrides.signal,
		abort: overrides.abort ?? (() => {}),
		hasPendingMessages: overrides.hasPendingMessages ?? (() => false),
		shutdown: overrides.shutdown ?? (() => {}),
		getContextUsage: overrides.getContextUsage ?? (() => undefined),
		compact: overrides.compact ?? (() => {}),
		getSystemPrompt: overrides.getSystemPrompt ?? (() => "base prompt"),
	};
}

/** Neutral `ExtensionCommandContext` members a test can override wholesale. */
export type CommandContextOverrides = ExtensionContextOverrides &
	Partial<Omit<ExtensionCommandContext, keyof ExtensionContext>>;

/** An `ExtensionCommandContext` fixture: the context fixture plus command controls. */
export function commandContext(overrides: CommandContextOverrides = {}): ExtensionCommandContext & { ui: RecordingUi } {
	return {
		...extensionContext(overrides),
		getSystemPromptOptions: overrides.getSystemPromptOptions ?? (() => ({ cwd: "/parent" })),
		waitForIdle: overrides.waitForIdle ?? (async () => {}),
		newSession: overrides.newSession ?? (async () => ({ cancelled: true })),
		fork: overrides.fork ?? (async () => ({ cancelled: true })),
		navigateTree: overrides.navigateTree ?? (async () => ({ cancelled: true })),
		switchSession: overrides.switchSession ?? (async () => ({ cancelled: true })),
		reload: overrides.reload ?? (async () => {}),
	};
}

/** Neutral `ExtensionToolContext` members a test can override wholesale. */
export type ToolContextOverrides = ExtensionContextOverrides &
	Partial<Pick<ExtensionToolContext, "executeTool">> & { tools?: ExtensionToolContext["tools"] };

/** An `ExtensionToolContext` fixture: the context fixture plus the tool surface. */
export function toolContext(overrides: ToolContextOverrides = {}): ExtensionToolContext & { ui: RecordingUi } {
	return {
		...extensionContext(overrides),
		tools: overrides.tools ?? [],
		executeTool:
			overrides.executeTool ??
			(async () => {
				throw new Error("executeTool is not available on the tool context fixture");
			}),
	};
}

/**
 * A `ui.custom` override that skips the component factory and resolves with the
 * given result, for tests that drive the code around a custom component.
 */
/** The `before_agent_start` event of a run a prompt starts, as Pi emits it, with an empty prompt and system prompt. */
export function runStartEvent(cwd: string): BeforeAgentStartEvent {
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
	};
}

export function customResolving(result: SubagentsOverlayResult): ExtensionUIContext["custom"] {
	// SAFETY: The custom contract binds its resolution type T through the factory's done callback, which this override never runs, so Promise<SubagentsOverlayResult> cannot satisfy the generic Promise<T> return; the value is sound for every caller whose T is SubagentsOverlayResult or a supertype, which is the only way tests use this fixture. `never` carries no claim about T and is the narrowest type the return position accepts.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY above; cast-free is impossible against the generic contract
	return async () => result as never;
}

/**
 * A `ui.custom` override that mounts the component through its factory like the
 * real UI does and settles through the factory's done callback, unlike
 * `customResolving` which skips the factory. Delivered results land in `results`
 * in completion order, so tests can assert exactly what done delivered and in
 * which order. The mounted component is disposed with the returned handle.
 */
export function customMounted(results: unknown[]): ExtensionUIContext["custom"] & { dispose(): void } {
	const tui = new FixtureTui(80, 24);
	const theme = rendererTheme();
	const keybindings = new TuiKeybindingsManager({});
	let mounted: (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }> | undefined;

	const custom = <T>(factory: CustomFactoryOf<T>): Promise<T> =>
		new Promise<T>((resolve) => {
			// SAFETY: The SDK types the factory's keybindings handle as its own manager subclass, whose distinguishing members are private and which has no constructible value export; function-parameter contravariance admits no constructible substitute and Reflect construction is lint-banned, so the fixture mounts with the pi-tui base manager. The factories mounted in this package (the subagents view) ignore the handle entirely.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY above; the SDK manager class is nominal and unconstructible in tests
			mounted = factory(tui, theme, keybindings as Parameters<typeof factory>[2], (result) => {
				results.push(result);
				resolve(result);
			});
		});

	return Object.assign(custom, {
		dispose(): void {
			void Promise.resolve(mounted).then((component) => component?.dispose?.());
		},
	});
}
