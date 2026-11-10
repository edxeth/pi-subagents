import type { BeforeAgentStartEvent } from "@earendil-works/pi-coding-agent";
import { PI_SUBAGENT_APPEND_SYSTEM_PROMPT } from "../launch/append-system.ts";
import {
	applySkillVisibilityToSkills,
	applySkillVisibilityToSystemPrompt,
	type SkillFileReadTool,
	PI_SUBAGENT_SKILL_VISIBILITY,
} from "../launch/skill-visibility.ts";

type ChildPromptEvent = Pick<BeforeAgentStartEvent, "systemPrompt" | "systemPromptOptions">;

/** System prompt section that carries the child's role note. */
const SUBAGENT_ROLE_SECTION = "subagent_role";

/**
 * What every child is told about its parent and its result. It states only facts that hold for every child, in
 * every session mode, so it names no tool the child may lack: messaging rules stay with the `subagent_message`
 * tool, which a child sees exactly when it has it.
 */
export const SUBAGENT_ROLE_NOTE =
	"You are a subagent. Your parent, an LLM agent session acting for the user, wrote your task. Your final assistant message is your result, so make it complete on its own.";

/** Marker lines that wrap context-file text meant only for the session that receives the user's task. */
const ROOT_ONLY_OPEN = "<!-- pi-subagents:root-only -->";

const ROOT_ONLY_CLOSE = "<!-- /pi-subagents:root-only -->";

/**
 * Remove every root-only block from the text of one context file: the two marker lines and the lines between
 * them. Blocks nest, and the outermost pair decides. A block whose open marker never closes stays, and so does a
 * close marker without an open one; `unmatched` reports either. Dropping the rest of a file could take rules that
 * every session needs.
 */
export function stripRootOnlyBlocks(text: string) {
	const kept: string[] = [];
	// The lines since the outermost open marker. They return to `kept` when that marker never closes.
	let block: string[] = [];
	let depth = 0;
	let unmatched = false;

	for (const line of text.split("\n")) {
		const marker = line.trim();

		if (marker === ROOT_ONLY_OPEN) {
			depth++;
			block.push(line);
			continue;
		}

		if (depth === 0) {
			if (marker === ROOT_ONLY_CLOSE) unmatched = true;
			kept.push(line);
			continue;
		}

		if (marker === ROOT_ONLY_CLOSE) depth--;

		if (depth === 0) block = [];
		else block.push(line);
	}

	if (depth > 0) {
		unmatched = true;
		kept.push(...block);
	}

	return { text: kept.join("\n"), unmatched };
}

function unmatchedMarkerWarning(path: string): string {
	return `${path} has a pi-subagents:root-only marker without its partner, so that text stays in this subagent.`;
}

function getSkillFileTool(selectedTools: readonly string[] | undefined): SkillFileReadTool | undefined {
	if (!selectedTools) return "read";

	return (["read", "bash"] as const).find((tool) => selectedTools.includes(tool));
}

function composeChildSystemPrompt(systemPrompt: string, appendSystemPrompt: string | undefined) {
	const parts = [systemPrompt, appendSystemPrompt, SUBAGENT_ROLE_NOTE].filter((part): part is string => !!part);

	return { systemPrompt: parts.join("\n\n") };
}

/**
 * Whether Pi renders the system prompt from `event.systemPromptOptions` after
 * every `before_agent_start` handler ran. Pi 0.86 introduced that structured
 * prompt together with the `sections` field; Pi 0.85 passes the options as
 * read-only inputs without `sections` and uses only a returned `systemPrompt`.
 */
export function rendersFromPromptOptions(event: ChildPromptEvent): boolean {
	return event.systemPromptOptions instanceof Object && "sections" in event.systemPromptOptions;
}

/**
 * Pi < 0.86: rewrite the pre-assembled prompt. The skills block is swapped
 * with the child's own file-read tool wording, mirroring that Pi's gate (the
 * block renders with `read`, or with `bash` when `read` is absent). The
 * inherited text and the role note follow, so the prompt always changes.
 * Root-only blocks stay: the rendered prompt does not say where one context
 * file ends and the next text begins, so a filter here could remove other text.
 */
function applyRenderedPromptOverrides(
	event: ChildPromptEvent,
	visibilitySpec: string | undefined,
	appendSystemPrompt: string | undefined,
): { systemPrompt: string } {
	let systemPrompt = event.systemPrompt;

	if (visibilitySpec) {
		systemPrompt = applySkillVisibilityToSystemPrompt(
			systemPrompt,
			event.systemPromptOptions?.skills ?? [],
			visibilitySpec,
			getSkillFileTool(event.systemPromptOptions?.selectedTools),
		);
	}

	return composeChildSystemPrompt(systemPrompt, appendSystemPrompt);
}

/** Pi >= 0.86: edit the structured prompt options in place; Pi renders the prompt from them afterwards. */
function applyStructuredPromptOverrides(
	options: ChildPromptEvent["systemPromptOptions"],
	visibilitySpec: string | undefined,
	appendSystemPrompt: string | undefined,
	warn: (message: string) => void,
): void {
	if (visibilitySpec) applySkillVisibilityToSkills(options.skills, visibilitySpec);

	options.contextFiles = options.contextFiles.map((file) => {
		const stripped = stripRootOnlyBlocks(file.content);

		if (stripped.unmatched) warn(unmatchedMarkerWarning(file.path));

		return { ...file, content: stripped.text };
	});

	// A section, as the time budget and the worktree note use, keeps the sections later extensions add.
	options.sections[SUBAGENT_ROLE_SECTION] = SUBAGENT_ROLE_NOTE;

	if (appendSystemPrompt) {
		options.appendSystemPrompt = options.appendSystemPrompt
			? `${options.appendSystemPrompt}\n\n${appendSystemPrompt}`
			: appendSystemPrompt;
	}
}

/**
 * Child-side system-prompt composition for the mandatory child extension:
 * drop the root-only blocks of the context files (structured prompt only),
 * apply skill visibility annotations, then any inherited append-system text,
 * then the role note. `warn` receives one message per context file that
 * holds a root-only marker without its partner.
 *
 * When Pi renders the prompt from the structured options, every change is
 * made there and nothing is returned: Pi then renders the skills block itself,
 * with the reader wording that matches the child's declared tools (also when a
 * tool such as codemode hides `read`), and the transcript records the prompt
 * the model receives. The appended text joins the addendum, where Pi also puts
 * `--append-system-prompt` text; the role note gets its own section. Older Pi
 * gets a rewritten prompt string.
 */
export function applyChildSystemPromptOverrides(
	event: ChildPromptEvent,
	warn: (message: string) => void = () => {},
): { systemPrompt: string } | undefined {
	const visibilitySpec = process.env[PI_SUBAGENT_SKILL_VISIBILITY]?.trim();
	const appendSystemPrompt = process.env[PI_SUBAGENT_APPEND_SYSTEM_PROMPT]?.trim();

	if (!rendersFromPromptOptions(event)) {
		return applyRenderedPromptOverrides(event, visibilitySpec, appendSystemPrompt);
	}

	applyStructuredPromptOverrides(event.systemPromptOptions, visibilitySpec, appendSystemPrompt, warn);

	return undefined;
}
