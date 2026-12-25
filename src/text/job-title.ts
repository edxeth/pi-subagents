// WARNING: imports nothing: the child's state file decoder loads it, and the child graph loads no pi-tui or typebox.

const TITLE_MAX_CHARS = 80;

// WARNING: checked before the graphemes are counted, so a huge input costs no segmentation.
const TITLE_MAX_UNITS = 320;

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// oxlint-disable-next-line no-control-regex -- control characters are what a title refuses
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/;

const LAYOUT_CHARS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/;

// oxlint-disable-next-line no-control-regex -- control characters are what shown text escapes
const SHOWN_ESCAPES = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g;

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const LONE_SURROGATES = new RegExp(LONE_SURROGATE.source, "g");

const LETTER_OR_DIGIT = /[\p{L}\p{Nd}]/u;

const EDGE_SPACES = /^ +| +$/g;

type TitleCheck = { kind: "ok"; title: string } | { kind: "missing" } | { kind: "refused"; problem: string };

function graphemeCount(text: string) {
	let count = 0;

	for (const _ of GRAPHEMES.segment(text)) count++;

	return count;
}

function refused(problem: string) {
	return { kind: "refused", problem } satisfies TitleCheck;
}

function titleCheck(raw: string) {
	if (raw.length > TITLE_MAX_UNITS) {
		return refused(`a title is too long: ${raw.length} UTF-16 units, at most ${TITLE_MAX_UNITS}`);
	}

	if (CONTROLS.test(raw)) return refused("a title has no line break, tab or other control character");

	if (LAYOUT_CHARS.test(raw)) return refused("a title has no direction mark, direction override or line separator");

	if (LONE_SURROGATE.test(raw)) return refused("a title has no lone UTF-16 surrogate");
	const title = raw.replace(EDGE_SPACES, "");

	if (title === "") return { kind: "missing" } satisfies TitleCheck;

	if (!LETTER_OR_DIGIT.test(title)) return refused("a title needs at least one letter or digit");
	const chars = graphemeCount(title);

	if (chars > TITLE_MAX_CHARS) return refused(`a title is too long: ${chars} characters, at most ${TITLE_MAX_CHARS}`);

	return { kind: "ok", title } satisfies TitleCheck;
}

export function checkedTitle(title: string | undefined) {
	const check = title === undefined ? ({ kind: "missing" } satisfies TitleCheck) : titleCheck(title);

	if (check.kind === "missing") throw new Error("Refused: action start needs a title.");

	if (check.kind === "refused") throw new Error(`Refused: ${check.problem}.`);

	return check.title;
}

export function storedTitle(title: string) {
	const check = titleCheck(title);

	return check.kind === "ok" ? check.title : undefined;
}

function escapeOne(char: string) {
	if (char === "\n") return "\\n";

	if (char === "\t") return "\\t";

	if (char === "\r") return "\\r";

	return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

export function escapeHidden(text: string) {
	return text.replace(SHOWN_ESCAPES, escapeOne);
}

export function shownTitle(title: string) {
	return escapeHidden(title.replace(LONE_SURROGATES, escapeOne)).replace(EDGE_SPACES, "");
}
