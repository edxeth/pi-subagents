import type { SessionContentBlock, SessionEntryLike, SubagentParamsInput } from "../types.ts";

export function isSetTabTitleToolEnabled(): boolean {
	return process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE === "1";
}

function areSubagentSessionTitlesDisabled(): boolean {
	return process.env.PI_SUBAGENT_DISABLE_SESSION_TITLES === "1";
}

// Split patterns live in named consts: an inline regex argument to .split()
// derails simple TS tokenizers.
const LINE_BREAKS = /\r?\n/;

const WHITESPACE_RUN = /\s+/;

const WHITESPACE_TOKENS = /(\s+)/;

const MAX_SUBAGENT_SESSION_TITLE_DESCRIPTION = 72;

const MAX_SUBAGENT_SESSION_TITLE_WORDS = 15;

// Quote and bracket characters are written as \x escapes: the classes match
// the identical characters, and literal quote or bracket characters inside a
// regex derail simple TS tokenizers.
const TITLE_CASE_WORD = /^[\x22\x27\x60\x28\x5b\x7b]*\p{Lu}\p{Ll}+[\p{Ll}\p{N}\x27’-]*[\x22\x27\x60\x5d\x29\x7d,:;]*$/u;

function isTitleCaseWord(word: string): boolean {
	return TITLE_CASE_WORD.test(word);
}

function sentenceCaseSubagentTitle(title: string): string {
	const words = title.split(WHITESPACE_RUN).filter(Boolean);
	const plainWords = words.filter((word) => /\p{L}/u.test(word));

	if (plainWords.length < 2) return title;

	const titleCasedWords = plainWords.filter(isTitleCaseWord);

	if (titleCasedWords.length / plainWords.length < 0.6) return title;

	let keptFirst = false;
	const cased: string[] = [];

	for (const word of title.split(WHITESPACE_TOKENS)) {
		if (!isTitleCaseWord(word)) {
			cased.push(word);
			continue;
		}

		// The first title-cased word starts the sentence and keeps its case.
		if (!keptFirst) {
			keptFirst = true;
			cased.push(word);
			continue;
		}

		cased.push(word.toLocaleLowerCase());
	}

	return cased.join("");
}

function stripOuterQuotes(value: string): string {
	// The quote characters are \x escapes: the class matches the identical
	// characters, and literal quote characters inside a regex derail simple TS
	// tokenizers.
	return value.replace(/^[\x22\x27\x60]+|[\x22\x27\x60]+$/g, "");
}

function collapseWhitespace(value: string): string {
	let collapsed = value.replace(/[\r\n]+/g, " ");

	return collapsed.replace(/\s+/g, " ");
}

function cleanSubagentSessionTitleDescription(raw: string): string {
	// Each regex replace sits in its own chain segment: chained regex-literal
	// replace calls derail simple TS tokenizers.
	let title = collapseWhitespace(stripOuterQuotes(raw))
		.replace(/[\p{Cf}]/gu, "")
		.trim();

	title = title.replace(/^(task|objective|goal|request|title)\s*:\s*/i, "");
	title = title.replace(/\b(?:reply|respond)\s+(?:with\s+)?(?:just\s+)?ok\b.*$/i, "");
	title = collapseWhitespace(title)
		.replace(/[.!?]+$/g, "")
		.trim();

	title = sentenceCaseSubagentTitle(title)
		.replace(/[.!?]+$/g, "")
		.trim();

	if (!title) return "";

	const words = title.split(WHITESPACE_RUN).filter(Boolean);

	if (words.length > MAX_SUBAGENT_SESSION_TITLE_WORDS) {
		title = words.slice(0, MAX_SUBAGENT_SESSION_TITLE_WORDS).join(" ");
	}

	if (title.length > MAX_SUBAGENT_SESSION_TITLE_DESCRIPTION) {
		title = title.slice(0, MAX_SUBAGENT_SESSION_TITLE_DESCRIPTION).trim();
		const lastSpace = title.lastIndexOf(" ");

		if (lastSpace > 18) title = title.slice(0, lastSpace).trim();
	}

	return title.replace(/[.!?]+$/g, "").trim();
}

function summarizeSubagentTaskForSessionTitle(task: string): string {
	const firstMeaningfulLine =
		task
			.split(LINE_BREAKS)
			.map((line) => line.trim())
			.find(Boolean) ?? "";

	return cleanSubagentSessionTitleDescription(firstMeaningfulLine);
}

export function getSubagentDisplayTitle(params: Pick<SubagentParamsInput, "title" | "task">): string {
	return cleanSubagentSessionTitleDescription(params.title ?? "") || summarizeSubagentTaskForSessionTitle(params.task);
}

export type SubagentTitleParams = Pick<SubagentParamsInput, "name" | "task" | "title"> & { agent?: string };

export function buildSubagentSessionTitle(params: SubagentTitleParams): string | undefined {
	if (areSubagentSessionTitlesDisabled()) return undefined;
	const agentType = (params.agent ?? params.name).trim();

	if (!agentType) return undefined;
	const description = getSubagentDisplayTitle(params);

	return description ? `[${agentType}] ${description}` : `[${agentType}]`;
}

/** The non-blank text blocks of the terminal assistant message, in content order. */
function terminalAssistantTexts(message: { content?: SessionContentBlock[] }): string[] {
	return (message.content ?? []).flatMap((block) =>
		block.type === "text" && block.text !== undefined && block.text.trim() !== "" ? [block.text] : [],
	);
}

export function getTerminalAssistantSummary(entries: SessionEntryLike[]): string | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];

		if (entry.type !== "message") continue;
		const message = entry.message;

		if (message?.role !== "assistant") return null;

		if (message.stopReason === "toolUse") return null;

		const texts = terminalAssistantTexts(message);

		return texts.length > 0 ? texts.join("\n") : null;
	}

	return null;
}

export function shouldReapStableTerminalSummary(running: Pick<{ autoExit?: boolean }, "autoExit">): boolean {
	return running.autoExit === true;
}
