import { posix } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The guard matcher of a worktree child: decides whether one tool call names
 * a checkout of the repository other than the child's own worktree, or the
 * folder that holds all child worktrees (plan decision 13). Pure logic over
 * strings; the child-side `tool_call` handler feeds it the event's tool name
 * and input. No Pi imports: `src/worktree/` loads in the detached verifier
 * supervisor.
 *
 * A file tool's `path` argument is one path: it is resolved as Pi resolves
 * it (resolveFileToolPath: `@`, `file://`, `.`, `..`), then blocked when it
 * lies in a protected root and not in a spelling of the own worktree.
 *
 * In any other text a protected root counts where a path starts with it: at
 * the start of the text or after a separator, and followed by the end of the
 * folder name; a path there that starts with any spelling of the own worktree
 * is never blocked, also below a protected worktree root. Before matching,
 * the text, the roots, and the own spellings drop harmless dot components
 * (`/./`, repeated `/`, a final `/.`). Block messages quote the path as
 * spelled.
 *
 * The guard is a guardrail, not a sandbox. It matches text only: relative
 * paths, `..` segments outside file-tool paths, variables such as `$HOME`,
 * shell escapes, and paths built at runtime are not resolved, programs that
 * write on their own get through, and Git hooks and filters run outside it.
 */

export interface WorktreeGuardConfig {
	/** Every checkout of the repository in all its spellings (from listProtectedRoots), plus the worktree root (the folder that holds all child worktrees) in its spellings. */
	protectedRoots: readonly string[];
	/** The child's own worktree (real path): the base of the equivalent path in block messages. */
	ownWorktree: string;
	/** Every spelling of the own worktree (given, real, `~/`; from pathForms): paths that start with one are never blocked. */
	ownWorktreeForms: readonly string[];
	/** Names of pi-subagents' own tools (exempt). */
	exemptTools: readonly string[];
}

export interface GuardBlock {
	tool: string;
	/** The protected path found in the input (as spelled there). */
	path: string;
	/** The same path inside the child's worktree, when the matched root is a checkout of the repository; null for the worktree root. */
	worktreeEquivalent: string | null;
	/** The message shown to the model: names the path, the worktree, and the equivalent path. */
	message: string;
}

/** JSON-like tool input as Pi delivers it. */
export type GuardInput = string | number | boolean | null | GuardInput[] | { [key: string]: GuardInput };

export interface WorktreeGuard {
	check(toolName: string, input: GuardInput): GuardBlock | null;
}

/** Pi's built-in file tools; each names its target in `path` (`ls`, `grep`, `find` may leave it out). */
const FILE_TOOL_NAMES: ReadonlySet<string> = new Set(["read", "write", "edit", "ls", "grep", "find"]);

const FILE_TOOL_PATH_ARGUMENT = "path";

const BASH_TOOL_NAME = "bash";

const BASH_COMMAND_ARGUMENT = "command";

/** Its script text is not checked: every tool call the script makes reaches the handler as its own call. */
const CODEMODE_TOOL_NAME = "codemode";

/**
 * Characters that end a path in text: whitespace, quotes, brackets, and the
 * shell separators `;`, `&`, `|`, `,`, `:`, which no folder name of a
 * checkout ends with. `.` and `-` are not boundaries: `repo.bak` and
 * `repo-worktrees` are other folders.
 */
const PATH_END = /[\s"'`()[\]{}<>;&|,:]/;

/**
 * Characters after which a path can start: whitespace, quotes, brackets (a
 * closing `)` ends a case pattern: `x)/repo/run`), redirections, `=`, and the
 * separators of PATH_END. After any other character (a letter, `/`, `.`,
 * `~`) the text continues a longer path.
 */
const PATH_START_AFTER = /[\s"'`()[\]{}<>=:;&|,]/;

/** Text without harmless dot components, with the index in the original text of each character. */
interface NormalizedText {
	text: string;
	/** `origin[i]` is the original index of `text[i]`; `origin[text.length]` is the original length. */
	origin: number[];
}

/** A run of slashes and `.` segments: where it ends, and whether its last segment is a `.`. */
interface SeparatorRun {
	next: number;
	endsWithDot: boolean;
}

interface RootMatch {
	root: string;
	/** Index of the root in the normalized text. */
	start: number;
	/** Index just past the path that starts with the root, in the normalized text. */
	end: number;
}

function isWithin(path: string, folder: string): boolean {
	return path === folder || path.startsWith(`${folder}/`);
}

/** The character at `index` ends a folder name: end of text, `/`, or a path end. */
function endsFolderName(text: string, index: number): boolean {
	const next = text.charAt(index);

	return next === "" || next === "/" || PATH_END.test(next);
}

/** A path can start at `index`: the start of the text, or after a separator. */
function startsPath(text: string, index: number): boolean {
	return index === 0 || PATH_START_AFTER.test(text.charAt(index - 1));
}

/**
 * The index after the run of slashes and `.` segments that starts with the
 * slash at `index`, and whether the run's last segment is a `.`. `..` and
 * hidden names such as `.pi` are not `.` segments. In one path a `.`
 * segment ends only at `/` or the end (`. name` is a folder name); in other
 * text it also ends at a path end (`repo/. x` names `repo/.` and `x`).
 */
function skipSeparatorRun(text: string, index: number, onePath: boolean): SeparatorRun {
	let next = index + 1;
	let endsWithDot = false;

	while (next < text.length) {
		const char = text.charAt(next);

		if (char === "/") {
			endsWithDot = false;
		} else if (char === "." && endsDotSegment(text, next + 1, onePath)) {
			endsWithDot = true;
		} else {
			break;
		}

		next += 1;
	}

	return { next, endsWithDot };
}

function endsDotSegment(text: string, index: number, onePath: boolean): boolean {
	const next = text.charAt(index);

	return onePath ? next === "" || next === "/" : endsFolderName(text, index);
}

/** Collapse `/./` and repeated `/` to one `/`, and drop a `/.` that ends a path. */
function normalizeDots(text: string, onePath: boolean): NormalizedText {
	let normalized = "";
	const origin: number[] = [];
	let index = 0;

	while (index < text.length) {
		if (text.charAt(index) === "/") {
			const run = skipSeparatorRun(text, index, onePath);

			// A run whose last segment is `.` stops at the end of the path: `repo/.` is `repo`.
			if (!run.endsWithDot) {
				normalized += "/";
				origin.push(index);
			}

			index = run.next;
		} else {
			normalized += text.charAt(index);
			origin.push(index);
			index += 1;
		}
	}

	origin.push(text.length);

	return { text: normalized, origin };
}

/** Index of the first path end at or after `index` (`/` continues the path), or the text length. */
function pathEnd(text: string, index: number): number {
	let end = index;

	while (end < text.length && !PATH_END.test(text.charAt(end))) end += 1;

	return end;
}

/** Start indices of `needle` in `text` where a path starts with it as a whole folder name. */
function pathOccurrences(text: string, needle: string): number[] {
	const starts: number[] = [];

	for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, index + 1)) {
		if (startsPath(text, index) && endsFolderName(text, index + needle.length)) starts.push(index);
	}

	return starts;
}

/**
 * Characters Pi's path resolver replaces with a plain space (`UNICODE_SPACES`
 * in Pi's dist/utils/paths.js).
 */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

const FILE_URL = /^file:\/\//;

/**
 * The path of a `file://` URL, as Pi converts it (`fileURLToPath`, which
 * percent-decodes and folds `.` and `..`). Pi calls the same function on the
 * same string, so a URL it rejects (another host, an encoded `/`) makes Pi's
 * resolver throw and the call fail before it touches a file; such a URL stays
 * as written.
 */
function fileUrlPath(url: string): string {
	try {
		return fileURLToPath(url);
	} catch {
		return url;
	}
}

/**
 * The file a built-in file tool's `path` names, resolved as far as the text
 * allows. Pi is the source of truth: every file tool resolves its path with
 * `resolveToCwd` (Pi's dist/core/tools/path-utils.js), that is `normalizePath`
 * with `normalizeUnicodeSpaces` and `stripAtPrefix`, then `path.resolve`
 * (Pi's dist/utils/paths.js). Mirrored here: Unicode spaces become spaces,
 * one leading `@` is dropped, a `file://` URL becomes its path, and `.`,
 * `..`, and repeated `/` fold lexically. Not mirrored: `~` stays, because
 * the protected roots carry `~/` spellings, and relative paths stay relative,
 * because the guard does not know the cwd.
 */
function resolveFileToolPath(value: string): string {
	let path = value.replace(UNICODE_SPACES, " ");

	if (path.startsWith("@")) path = path.slice(1);

	if (FILE_URL.test(path)) path = fileUrlPath(path);

	return posix.normalize(path);
}

/**
 * The protected root that a file tool's resolved `path` lies in (the
 * longest one), or null when it lies in a spelling of the own worktree or in
 * no root. The value is one path, so nothing inside it starts another path.
 */
function containingRoot(path: string, roots: readonly string[], ownForms: readonly string[]): string | null {
	if (ownForms.some((form) => isWithin(path, form))) return null;

	let found: string | null = null;

	for (const root of roots) {
		if (isWithin(path, root) && (found === null || root.length > found.length)) found = root;
	}

	return found;
}

/**
 * The first protected path in the normalized `text`, skipping every root
 * that lies inside a path starting with an own-worktree spelling. At one
 * index the longest root wins, so a checkout below another protected root is
 * reported as itself.
 */
function findProtectedPath(text: string, roots: readonly string[], ownForms: readonly string[]): RootMatch | null {
	const ownSpans = ownForms.flatMap((form) =>
		pathOccurrences(text, form).map((start) => [start, pathEnd(text, start + form.length)]),
	);

	let found: RootMatch | null = null;

	for (const root of roots) {
		for (const start of pathOccurrences(text, root)) {
			if (ownSpans.some(([from, to]) => start >= from && start < to)) continue;

			if (found === null || start < found.start || (start === found.start && root.length > found.root.length)) {
				found = { root, start, end: pathEnd(text, start + root.length) };
			}
		}
	}

	return found;
}

/** True for a string: only strings have String.prototype as their direct prototype. */
function isText(input: GuardInput | undefined): input is string {
	return input != null && Object.getPrototypeOf(input) === String.prototype;
}

/** True for an object that is not an array, also one without a prototype. */
function isRecord(input: GuardInput): input is { [key: string]: GuardInput } {
	return Object(input) === input && !Array.isArray(input);
}

/** Every string in `input`: the input itself, object values, and array items, recursively. */
function collectStrings(input: GuardInput): string[] {
	if (isText(input)) return [input];

	if (Array.isArray(input)) return input.flatMap(collectStrings);

	if (isRecord(input)) return Object.values(input).flatMap(collectStrings);

	return [];
}

/** One string the guard checks: a file tool's path argument is one path; any other text may name several. */
interface CheckedText {
	value: string;
	onePath: boolean;
}

function asCommandTexts(values: readonly string[]): CheckedText[] {
	return values.map((value) => ({ value, onePath: false }));
}

/**
 * The string argument `name` of an object input, if there is one. Pi
 * validates arguments before `tool_call`, so the input of a built-in tool is
 * an object; any other input fails closed: every string in it is checked as
 * command text.
 */
function stringArgument(input: GuardInput, name: string, onePath: boolean): CheckedText[] {
	if (!isRecord(input)) return asCommandTexts(collectStrings(input));

	const value = input[name];

	return isText(value) ? [{ value, onePath }] : [];
}

/** The texts the guard checks for one tool, following the per-tool rules of decision 13. */
function textsToCheck(toolName: string, input: GuardInput): CheckedText[] {
	if (toolName === CODEMODE_TOOL_NAME) return [];

	if (FILE_TOOL_NAMES.has(toolName)) return stringArgument(input, FILE_TOOL_PATH_ARGUMENT, true);

	if (toolName === BASH_TOOL_NAME) return stringArgument(input, BASH_COMMAND_ARGUMENT, false);

	return asCommandTexts(collectStrings(input));
}

function blockMessage(path: string, ownWorktree: string, worktreeEquivalent: string | null): string {
	const scope = `You work only in your own worktree ${ownWorktree}.`;

	if (worktreeEquivalent === null) {
		return `Blocked: ${path} is in the folder of child worktrees. ${scope} Other children's worktrees are off limits.`;
	}

	return `Blocked: ${path} is in a checkout of this repository outside your worktree. ${scope} Use the same path in your worktree instead: ${worktreeEquivalent}`;
}

export function createWorktreeGuard(config: WorktreeGuardConfig): WorktreeGuard {
	const { ownWorktree, exemptTools } = config;
	const protectedRoots = config.protectedRoots.map((root) => normalizeDots(root, true).text);
	const ownForms = [ownWorktree, ...config.ownWorktreeForms].map((form) => normalizeDots(form, true).text);

	if (protectedRoots.includes("")) {
		throw new Error("worktree guard: a protected root is empty, which would match every text");
	}

	if (ownForms.includes("")) {
		throw new Error("worktree guard: the own worktree or one of its spellings is empty; each must be a path");
	}

	const exempt = new Set(exemptTools);
	// The worktree root is a protected root that holds a spelling of the own worktree; it and the
	// roots below it (other children's worktrees) have no equivalent in the own worktree.
	const worktreeRoots = protectedRoots.filter((root) => ownForms.some((form) => form !== root && isWithin(form, root)));
	const isWorktreeArea = (root: string): boolean => worktreeRoots.some((folder) => isWithin(root, folder));

	const block = (tool: string, path: string, root: string, rest: string): GuardBlock => {
		const worktreeEquivalent = isWorktreeArea(root) ? null : `${ownWorktree}${rest}`;

		return { tool, path, worktreeEquivalent, message: blockMessage(path, ownWorktree, worktreeEquivalent) };
	};

	return {
		check(toolName, input) {
			if (exempt.has(toolName)) return null;

			for (const { value, onePath } of textsToCheck(toolName, input)) {
				if (onePath) {
					const resolved = resolveFileToolPath(value);
					const root = containingRoot(resolved, protectedRoots, ownForms);

					if (root !== null) return block(toolName, value, root, resolved.slice(root.length));

					continue;
				}

				const { text, origin } = normalizeDots(value, false);
				const match = findProtectedPath(text, protectedRoots, ownForms);

				if (match === null) continue;

				const path = value.slice(origin[match.start], origin[match.end]);

				return block(toolName, path, match.root, text.slice(match.start + match.root.length, match.end));
			}

			return null;
		},
	};
}
