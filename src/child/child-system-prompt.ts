import type { BeforeAgentStartEvent } from "@earendil-works/pi-coding-agent";
import { PI_SUBAGENT_APPEND_SYSTEM_PROMPT } from "../launch/append-system.ts";
import {
	applySkillVisibilityToSkills,
	applySkillVisibilityToSystemPrompt,
	PI_SUBAGENT_SKILL_VISIBILITY,
} from "../launch/skills/skill-visibility.ts";

type ChildPromptEvent = Pick<BeforeAgentStartEvent, "systemPrompt" | "systemPromptOptions">;

const SUBAGENT_ROLE_SECTION = "subagent_role";

export const SUBAGENT_ROLE_NOTE =
	"You are a subagent. Your parent, an LLM agent session acting for the user, wrote your task. Your final assistant message is your result, so make it complete on its own. Where your instructions tell you to ask the user, ask your parent instead.";

const ROOT_ONLY_OPEN = "<!-- pi-subagents:root-only -->";

const ROOT_ONLY_CLOSE = "<!-- /pi-subagents:root-only -->";

export function stripRootOnlyBlocks(text: string) {
	const kept: string[] = [];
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

function unmatchedMarkerWarning(path: string) {
	return `${path} has a pi-subagents:root-only marker without its partner, so that text stays in this subagent.`;
}

function getSkillFileTool(selectedTools: readonly string[] | undefined) {
	if (!selectedTools) return "read";

	return (["read", "bash"] as const).find((tool) => selectedTools.includes(tool));
}

function composeChildSystemPrompt(systemPrompt: string, appendSystemPrompt: string | undefined) {
	const parts = [systemPrompt, appendSystemPrompt, SUBAGENT_ROLE_NOTE].filter((part): part is string => !!part);

	return { systemPrompt: parts.join("\n\n") };
}

export function rendersFromPromptOptions(event: ChildPromptEvent) {
	return event.systemPromptOptions instanceof Object && "sections" in event.systemPromptOptions;
}

function applyRenderedPromptOverrides(
	event: ChildPromptEvent,
	visibilitySpec: string | undefined,
	appendSystemPrompt: string | undefined,
) {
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

function applyStructuredPromptOverrides(
	options: ChildPromptEvent["systemPromptOptions"],
	visibilitySpec: string | undefined,
	appendSystemPrompt: string | undefined,
	warn: (message: string) => void,
) {
	if (visibilitySpec) applySkillVisibilityToSkills(options.skills, visibilitySpec);

	options.contextFiles = options.contextFiles.map((file) => {
		const stripped = stripRootOnlyBlocks(file.content);

		if (stripped.unmatched) warn(unmatchedMarkerWarning(file.path));

		return { ...file, content: stripped.text };
	});

	options.sections[SUBAGENT_ROLE_SECTION] = SUBAGENT_ROLE_NOTE;

	if (appendSystemPrompt) {
		options.appendSystemPrompt = options.appendSystemPrompt
			? `${options.appendSystemPrompt}\n\n${appendSystemPrompt}`
			: appendSystemPrompt;
	}
}

export function applyChildSystemPromptOverrides(event: ChildPromptEvent, warn: (message: string) => void = () => {}) {
	const visibilitySpec = process.env[PI_SUBAGENT_SKILL_VISIBILITY]?.trim();
	const appendSystemPrompt = process.env[PI_SUBAGENT_APPEND_SYSTEM_PROMPT]?.trim();

	if (!rendersFromPromptOptions(event)) {
		return applyRenderedPromptOverrides(event, visibilitySpec, appendSystemPrompt);
	}

	applyStructuredPromptOverrides(event.systemPromptOptions, visibilitySpec, appendSystemPrompt, warn);

	return undefined;
}
