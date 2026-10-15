import type { BeforeAgentStartEvent } from "@earendil-works/pi-coding-agent";
import { PI_SUBAGENT_APPEND_SYSTEM_PROMPT } from "../launch/append-system.ts";
import {
	applySkillVisibilityToSkills,
	applySkillVisibilityToSystemPrompt,
	type SkillFileReadTool,
	PI_SUBAGENT_SKILL_VISIBILITY,
} from "../launch/skill-visibility.ts";

type ChildPromptEvent = Pick<BeforeAgentStartEvent, "systemPrompt" | "systemPromptOptions">;

function getSkillFileTool(selectedTools: readonly string[] | undefined): SkillFileReadTool | undefined {
	if (!selectedTools) return "read";

	return (["read", "bash"] as const).find((tool) => selectedTools.includes(tool));
}

function composeChildSystemPrompt(
	systemPrompt: string,
	originalSystemPrompt: string,
	appendSystemPrompt: string | undefined,
): { systemPrompt: string } | undefined {
	if (!appendSystemPrompt && systemPrompt === originalSystemPrompt) return undefined;

	if (!appendSystemPrompt) return { systemPrompt };

	return { systemPrompt: `${systemPrompt}\n\n${appendSystemPrompt}` };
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
 * block renders with `read`, or with `bash` when `read` is absent).
 */
function applyRenderedPromptOverrides(
	event: ChildPromptEvent,
	visibilitySpec: string | undefined,
	appendSystemPrompt: string | undefined,
): { systemPrompt: string } | undefined {
	let systemPrompt = event.systemPrompt;

	if (visibilitySpec) {
		systemPrompt = applySkillVisibilityToSystemPrompt(
			systemPrompt,
			event.systemPromptOptions?.skills ?? [],
			visibilitySpec,
			getSkillFileTool(event.systemPromptOptions?.selectedTools),
		);
	}

	return composeChildSystemPrompt(systemPrompt, event.systemPrompt, appendSystemPrompt);
}

/** Pi >= 0.86: edit the structured prompt options in place; Pi renders the prompt from them afterwards. */
function applyStructuredPromptOverrides(
	options: ChildPromptEvent["systemPromptOptions"],
	visibilitySpec: string | undefined,
	appendSystemPrompt: string | undefined,
): void {
	if (visibilitySpec) applySkillVisibilityToSkills(options.skills, visibilitySpec);

	if (appendSystemPrompt) {
		options.appendSystemPrompt = options.appendSystemPrompt
			? `${options.appendSystemPrompt}\n\n${appendSystemPrompt}`
			: appendSystemPrompt;
	}
}

/**
 * Child-side system-prompt composition for the mandatory child extension:
 * apply skill visibility annotations first, then any inherited append-system
 * text.
 *
 * When Pi renders the prompt from the structured options, both changes are
 * made there and nothing is returned: Pi then renders the skills block itself,
 * with the reader wording that matches the child's declared tools (also when a
 * tool such as codemode hides `read`), and the transcript records the prompt
 * the model receives. The appended text joins the addendum, where Pi also puts
 * `--append-system-prompt` text. Older Pi gets a rewritten prompt string, or
 * undefined when nothing changes.
 */
export function applyChildSystemPromptOverrides(event: ChildPromptEvent): { systemPrompt: string } | undefined {
	const visibilitySpec = process.env[PI_SUBAGENT_SKILL_VISIBILITY]?.trim();
	const appendSystemPrompt = process.env[PI_SUBAGENT_APPEND_SYSTEM_PROMPT]?.trim();

	if (!rendersFromPromptOptions(event)) {
		return applyRenderedPromptOverrides(event, visibilitySpec, appendSystemPrompt);
	}

	applyStructuredPromptOverrides(event.systemPromptOptions, visibilitySpec, appendSystemPrompt);

	return undefined;
}
