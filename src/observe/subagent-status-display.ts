export const CUT_NOTE = "… cut: the More call below reads on from here";

export const OBSERVATION_HEADER = "Observation data from";

export type DisplayState = "running" | "ok" | "error" | "none";

export interface DisplayCall {
	tool: string;
	code?: string | undefined;
	language?: string | undefined;
	path?: string | undefined;
	text?: string | undefined;
}

export interface DisplayStep {
	number: string;
	depth: number;
	call: DisplayCall;
	state: DisplayState;
	note: string;
	match?: string | undefined;
}

export interface DisplayJob {
	id: string;
	title?: string | undefined;
	state: DisplayState;
	call: DisplayCall;
	note: string;
	output?: string[] | undefined;
}

export interface DisplayRosterRow {
	name: string;
	agent?: string | undefined;
	path?: string | undefined;
	state: DisplayState;
	text: string;
}

export interface DisplayOutput {
	lines: string[];
	path?: string | undefined;
	more?: string | undefined;
	tail?: boolean | undefined;
	cutAt?: number | undefined;
	total?: number | undefined;
}

export type StatusDisplay =
	| { kind: "roster"; label: string; rows: DisplayRosterRow[]; more: number; notes?: string[] | undefined }
	| {
			kind: "summary";
			name: string;
			state: DisplayState;
			headline: string;
			call?: DisplayCall | undefined;
			output?: DisplayOutput | undefined;
			facts: string;
			reply?: string | undefined;
			failure?: string | undefined;
			jobs?: DisplayJob[] | undefined;
	  }
	| {
			kind: "steps";
			name: string;
			search?: boolean | undefined;
			steps: DisplayStep[];
			more?: string | undefined;
			notes: string[];
	  }
	| {
			kind: "open";
			name: string;
			title?: string | undefined;
			step: DisplayStep;
			code?: DisplayCall | undefined;
			codeCutAt?: number | undefined;
			args?: string[] | undefined;
			calls?: DisplayStep[] | undefined;
			output?: DisplayOutput | undefined;
			notes?: string[] | undefined;
			more?: string | undefined;
	  }
	| { kind: "note"; tone: "error" | "warning" | "muted"; text: string };

export interface StatusDetails {
	display?: StatusDisplay | undefined;
	[key: string]: string | number | boolean | StatusDisplay | undefined;
}
