import type { CursorPosition } from "./history-cursor.ts";
import type { SearchPattern } from "./search-pattern.ts";

export interface OpenRequest {
	number: string;
	cursor: CursorPosition | undefined;
	pattern: SearchPattern | undefined;
	context: number;
}

export const OPEN_PAGE_BYTES = 16 * 1024;

export const OPEN_DEFAULT_BYTES = 4096;

export const CUT_LINE_BYTES = 200;

export const MAX_HITS = 200;

export const CONTEXT_LINE_CHARS = 400;

export const MATCH_WINDOW_CHARS = 150;
