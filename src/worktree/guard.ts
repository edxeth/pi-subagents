import { posix } from "node:path";
import { fileURLToPath } from "node:url";

export interface WorktreeGuardConfig {
	protectedRoots: readonly string[];
	ownWorktree: string;
	ownWorktreeForms: readonly string[];
	exemptTools: readonly string[];
}

export interface GuardBlock {
	tool: string;
	path: string;
	worktreeEquivalent: string | null;
	message: string;
}

export type GuardInput = string | number | boolean | null | GuardInput[] | { [key: string]: GuardInput };

export interface WorktreeGuard {
	check(toolName: string, input: GuardInput): GuardBlock | null;
}

const FILE_TOOL_NAMES: ReadonlySet<string> = new Set(["read", "write", "edit", "ls", "grep", "find"]);

const FILE_TOOL_PATH_ARGUMENT = "path";

const BASH_TOOL_NAME = "bash";

const BASH_COMMAND_ARGUMENT = "command";

const CODEMODE_TOOL_NAME = "codemode";

const PATH_END = /[\s"'`()[\]{}<>;&|,:]/;

const PATH_START_AFTER = /[\s"'`()[\]{}<>=:;&|,]/;

interface NormalizedText {
	text: string;
	origin: number[];
}

interface SeparatorRun {
	next: number;
	endsWithDot: boolean;
}

interface RootMatch {
	root: string;
	start: number;
	end: number;
}

function isWithin(path: string, folder: string) {
	return path === folder || path.startsWith(`${folder}/`);
}

function endsFolderName(text: string, index: number) {
	const next = text.charAt(index);

	return next === "" || next === "/" || PATH_END.test(next);
}

function startsPath(text: string, index: number) {
	return index === 0 || PATH_START_AFTER.test(text.charAt(index - 1));
}

function skipSeparatorRun(text: string, index: number, onePath: boolean) {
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

	return { next, endsWithDot } satisfies SeparatorRun;
}

function endsDotSegment(text: string, index: number, onePath: boolean) {
	const next = text.charAt(index);

	return onePath ? next === "" || next === "/" : endsFolderName(text, index);
}

function normalizeDots(text: string, onePath: boolean) {
	let normalized = "";
	const origin: number[] = [];
	let index = 0;

	while (index < text.length) {
		if (text.charAt(index) === "/") {
			const run = skipSeparatorRun(text, index, onePath);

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

	return { text: normalized, origin } satisfies NormalizedText;
}

function pathEnd(text: string, index: number) {
	let end = index;

	while (end < text.length && !PATH_END.test(text.charAt(end))) end += 1;

	return end;
}

function pathOccurrences(text: string, needle: string) {
	const starts: number[] = [];

	for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, index + 1)) {
		if (startsPath(text, index) && endsFolderName(text, index + needle.length)) starts.push(index);
	}

	return starts;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

const FILE_URL = /^file:\/\//;

function fileUrlPath(url: string) {
	try {
		return fileURLToPath(url);
	} catch {
		return url;
	}
}

function resolveFileToolPathAsPiDoes(value: string) {
	let path = value.replace(UNICODE_SPACES, " ");

	if (path.startsWith("@")) path = path.slice(1);

	if (FILE_URL.test(path)) path = fileUrlPath(path);

	return posix.normalize(path);
}

function containingRoot(path: string, roots: readonly string[], ownForms: readonly string[]) {
	if (ownForms.some((form) => isWithin(path, form))) return null;

	let found: string | null = null;

	for (const root of roots) {
		if (isWithin(path, root) && (found === null || root.length > found.length)) found = root;
	}

	return found;
}

function findProtectedPath(text: string, roots: readonly string[], ownForms: readonly string[]) {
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

function isText(input: GuardInput | undefined): input is string {
	return input != null && Object.getPrototypeOf(input) === String.prototype;
}

function isRecord(input: GuardInput): input is { [key: string]: GuardInput } {
	return Object(input) === input && !Array.isArray(input);
}

function collectStrings(input: GuardInput) {
	const strings: string[] = [];

	function visit(value: GuardInput) {
		if (isText(value)) strings.push(value);
		else if (Array.isArray(value)) value.forEach(visit);
		else if (isRecord(value)) Object.values(value).forEach(visit);
	}

	visit(input);

	return strings;
}

interface CheckedText {
	value: string;
	onePath: boolean;
}

function asCommandTexts(values: readonly string[]) {
	return values.map((value) => ({ value, onePath: false }) satisfies CheckedText);
}

function stringArgument(input: GuardInput, name: string, onePath: boolean) {
	if (!isRecord(input)) return asCommandTexts(collectStrings(input));

	const value = input[name];

	return isText(value) ? [{ value, onePath } satisfies CheckedText] : [];
}

function textsToCheck(toolName: string, input: GuardInput) {
	if (toolName === CODEMODE_TOOL_NAME) return [];

	if (FILE_TOOL_NAMES.has(toolName)) return stringArgument(input, FILE_TOOL_PATH_ARGUMENT, true);

	if (toolName === BASH_TOOL_NAME) return stringArgument(input, BASH_COMMAND_ARGUMENT, false);

	return asCommandTexts(collectStrings(input));
}

function blockMessage(path: string, ownWorktree: string, worktreeEquivalent: string | null) {
	const scope = `You work only in your own worktree ${ownWorktree}.`;

	if (worktreeEquivalent === null) {
		return `Blocked: ${path} is in the folder of child worktrees. ${scope} Other children's worktrees are off limits.`;
	}

	return `Blocked: ${path} is in a checkout of this repository outside your worktree. ${scope} Use the same path in your worktree instead: ${worktreeEquivalent}`;
}

export function createWorktreeGuard(config: WorktreeGuardConfig) {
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
	const worktreeRoots = protectedRoots.filter((root) => ownForms.some((form) => form !== root && isWithin(form, root)));
	const isWorktreeArea = (root: string) => worktreeRoots.some((folder) => isWithin(root, folder));

	const block = (tool: string, path: string, root: string, rest: string) => {
		const worktreeEquivalent = isWorktreeArea(root) ? null : `${ownWorktree}${rest}`;

		return {
			tool,
			path,
			worktreeEquivalent,
			message: blockMessage(path, ownWorktree, worktreeEquivalent),
		} satisfies GuardBlock;
	};

	return {
		check(toolName, input) {
			if (exempt.has(toolName)) return null;

			for (const { value, onePath } of textsToCheck(toolName, input)) {
				if (onePath) {
					const resolved = resolveFileToolPathAsPiDoes(value);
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
	} satisfies WorktreeGuard;
}
