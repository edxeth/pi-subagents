import type {
	Component,
	OverlayHandle,
	ProgramStatus,
	Terminal,
	TerminalColorScheme,
	TerminalColors,
	TUI,
	TuiInputListener,
	TuiStopOptions,
} from "@earendil-works/pi-tui";

/** A `Terminal` fixture: configurable dimensions, every real I/O call throws. */
class FixtureTerminal implements Terminal {
	columns: number;

	rows: number;

	constructor(columns = 80, rows = 24) {
		this.columns = columns;
		this.rows = rows;
	}

	start(): void {
		throw new Error("terminal start is not available on FixtureTerminal");
	}

	stop(): void {
		throw new Error("terminal stop is not available on FixtureTerminal");
	}

	drainInput(): Promise<void> {
		throw new Error("terminal drainInput is not available on FixtureTerminal");
	}

	write(_data: string): void {
		throw new Error("terminal write is not available on FixtureTerminal");
	}

	get kittyProtocolActive(): boolean {
		return false;
	}

	moveBy(_lines: number): void {
		throw new Error("terminal moveBy is not available on FixtureTerminal");
	}

	hideCursor(): void {
		throw new Error("terminal hideCursor is not available on FixtureTerminal");
	}

	showCursor(): void {
		throw new Error("terminal showCursor is not available on FixtureTerminal");
	}

	clearLine(): void {
		throw new Error("terminal clearLine is not available on FixtureTerminal");
	}

	clearFromCursor(): void {
		throw new Error("terminal clearFromCursor is not available on FixtureTerminal");
	}

	clearScreen(): void {
		throw new Error("terminal clearScreen is not available on FixtureTerminal");
	}

	setTitle(_title: string): void {
		throw new Error("terminal setTitle is not available on FixtureTerminal");
	}

	setProgress(_active: boolean): void {
		throw new Error("terminal setProgress is not available on FixtureTerminal");
	}

	setProgramStatus(_status: ProgramStatus): void {
		throw new Error("terminal setProgramStatus is not available on FixtureTerminal");
	}
}

/**
 * A `TUI` fixture for components under test. Rendering requests are counted;
 * everything that would drive a real terminal throws so accidental dependence
 * fails the test loudly.
 */
export class FixtureTui implements TUI {
	readonly mode = "regular" as const;

	children: Component[] = [];

	readonly terminal: FixtureTerminal;

	readonly fullRedraws = 0;

	renderRequests = 0;

	constructor(columns = 80, rows = 24) {
		this.terminal = new FixtureTerminal(columns, rows);
	}

	addChild(_component: Component): void {}

	removeChild(_component: Component): void {}

	clear(): void {}

	getShowHardwareCursor(): boolean {
		return false;
	}

	setShowHardwareCursor(_enabled: boolean): void {}

	getClearOnShrink(): boolean {
		return false;
	}

	setClearOnShrink(_enabled: boolean): void {}

	setFocus(_component: Component | null): void {}

	showOverlay(_component: Component, _options?: Parameters<TUI["showOverlay"]>[1]): OverlayHandle {
		throw new Error("showOverlay is not available on FixtureTui");
	}

	hideOverlay(): void {}

	hasOverlay(): boolean {
		return false;
	}

	start(): void {}

	stop(_options?: TuiStopOptions): void {}

	render(_width: number): string[] {
		throw new Error("render is not available on FixtureTui");
	}

	invalidate(): void {}

	renderNow(_force?: boolean): void {}

	requestRender(_force?: boolean): void {
		this.renderRequests++;
	}

	addInputListener(_listener: TuiInputListener): () => void {
		return () => {};
	}

	removeInputListener(_listener: TuiInputListener): void {}

	onTerminalColorSchemeChange(_listener: (scheme: TerminalColorScheme) => void): () => void {
		return () => {};
	}

	setTerminalColorSchemeNotifications(_enabled: boolean): void {}

	queryTerminalColors(_options: {
		timeoutMs: number;
		onLateReply?: (colors: TerminalColors) => void;
	}): Promise<TerminalColors> {
		throw new Error("queryTerminalColors is not available on FixtureTui");
	}
}
