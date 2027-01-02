import type {
	Component,
	ProgramStatus,
	Terminal,
	TerminalColorScheme,
	TerminalColors,
	TUI,
	TuiInputListener,
	TuiMode,
	TuiStopOptions,
} from "@earendil-works/pi-tui";

function unavailable(message: string): never {
	throw new Error(message);
}

class FixtureTerminal implements Terminal {
	columns: number;

	rows: number;

	constructor(columns = 80, rows = 24) {
		this.columns = columns;
		this.rows = rows;
	}

	start() {
		throw new Error("terminal start is not available on FixtureTerminal");
	}

	stop() {
		throw new Error("terminal stop is not available on FixtureTerminal");
	}

	drainInput() {
		return unavailable("terminal drainInput is not available on FixtureTerminal");
	}

	write(_data: string) {
		throw new Error("terminal write is not available on FixtureTerminal");
	}

	get kittyProtocolActive() {
		return false;
	}

	moveBy(_lines: number) {
		throw new Error("terminal moveBy is not available on FixtureTerminal");
	}

	hideCursor() {
		throw new Error("terminal hideCursor is not available on FixtureTerminal");
	}

	showCursor() {
		throw new Error("terminal showCursor is not available on FixtureTerminal");
	}

	clearLine() {
		throw new Error("terminal clearLine is not available on FixtureTerminal");
	}

	clearFromCursor() {
		throw new Error("terminal clearFromCursor is not available on FixtureTerminal");
	}

	clearScreen() {
		throw new Error("terminal clearScreen is not available on FixtureTerminal");
	}

	setTitle(_title: string) {
		throw new Error("terminal setTitle is not available on FixtureTerminal");
	}

	setProgress(_active: boolean) {
		throw new Error("terminal setProgress is not available on FixtureTerminal");
	}

	setProgramStatus(_status: ProgramStatus) {
		throw new Error("terminal setProgramStatus is not available on FixtureTerminal");
	}
}

export class FixtureTui implements TUI {
	readonly mode: TuiMode;

	children: Component[] = [];

	readonly terminal: FixtureTerminal;

	readonly fullRedraws = 0;

	renderRequests = 0;

	constructor(columns = 80, rows = 24, mode: TuiMode = "regular") {
		this.mode = mode;
		this.terminal = new FixtureTerminal(columns, rows);
	}

	addChild(_component: Component) {}

	removeChild(_component: Component) {}

	clear() {}

	getShowHardwareCursor() {
		return false;
	}

	setShowHardwareCursor(_enabled: boolean) {}

	getClearOnShrink() {
		return false;
	}

	setClearOnShrink(_enabled: boolean) {}

	setFocus(_component: Component | null) {}

	showOverlay(_component: Component, _options?: Parameters<TUI["showOverlay"]>[1]) {
		return unavailable("showOverlay is not available on FixtureTui");
	}

	hideOverlay() {}

	hasOverlay() {
		return false;
	}

	start() {}

	stop(_options?: TuiStopOptions) {}

	render(_width: number) {
		return unavailable("render is not available on FixtureTui");
	}

	invalidate() {}

	renderNow(_force?: boolean) {}

	requestRender(_force?: boolean) {
		this.renderRequests++;
	}

	addInputListener(_listener: TuiInputListener) {
		return () => {};
	}

	removeInputListener(_listener: TuiInputListener) {}

	onTerminalColorSchemeChange(_listener: (scheme: TerminalColorScheme) => void) {
		return () => {};
	}

	setTerminalColorSchemeNotifications(_enabled: boolean) {}

	setSuspendSignalHandler(_handler: (() => void) | undefined) {}

	queryTerminalColors(_options: { timeoutMs: number; onLateReply?: (colors: TerminalColors) => void }) {
		return unavailable("queryTerminalColors is not available on FixtureTui");
	}
}
