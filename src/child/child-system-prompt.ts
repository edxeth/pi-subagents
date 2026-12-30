import { childAutoExits, isInteractiveChild, launchedPromptChanges } from "../launch-contract/child-launch-env.ts";
import { applySkillVisibilityToSkills, applySkillVisibilityToSystemPrompt } from "../launch/skills/skill-visibility.ts";
import { rendersFromPromptOptions, type SectionPromptEvent } from "../session/prompt-sections.ts";

const SUBAGENT_ROLE_SECTION = "subagent_role";

const ROLE =
	"You are a subagent. Your parent, an LLM agent session acting for the user, wrote your task. Your final assistant message is your result, so make it complete on its own.";

const BACKGROUND =
	"You run in the background: no user watches you or can answer you. Put every question, clarification or choice to your parent, also where your instructions tell you to ask the user.";

const INTERACTIVE =
	"You run interactively, in a terminal where the user can watch you and type to you. You can ask both: the user directly, and your parent about the task it wrote.";

const INTERACTIVE_AUTO_EXIT =
	"This terminal closes when your turn ends, so ask the user only with a tool that waits for the answer. Without such a tool, ask your parent.";

export function subagentRoleNote(env: NodeJS.ProcessEnv = process.env) {
	if (!isInteractiveChild(env)) return `${ROLE} ${BACKGROUND}`;

	return childAutoExits(env) ? `${ROLE} ${INTERACTIVE} ${INTERACTIVE_AUTO_EXIT}` : `${ROLE} ${INTERACTIVE}`;
}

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
	const parts = [systemPrompt, appendSystemPrompt, subagentRoleNote()].filter((part): part is string => !!part);

	return { systemPrompt: parts.join("\n\n") };
}

function applyRenderedPromptOverrides(
	event: SectionPromptEvent,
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
	options: SectionPromptEvent["systemPromptOptions"],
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

	options.sections[SUBAGENT_ROLE_SECTION] = subagentRoleNote();

	if (appendSystemPrompt) {
		options.appendSystemPrompt = options.appendSystemPrompt
			? `${options.appendSystemPrompt}\n\n${appendSystemPrompt}`
			: appendSystemPrompt;
	}
}

export function applyChildSystemPromptOverrides(event: SectionPromptEvent, warn: (message: string) => void) {
	const { skillVisibility: visibilitySpec, appendSystemPrompt } = launchedPromptChanges();

	if (!rendersFromPromptOptions(event)) {
		return applyRenderedPromptOverrides(event, visibilitySpec, appendSystemPrompt);
	}

	applyStructuredPromptOverrides(event.systemPromptOptions, visibilitySpec, appendSystemPrompt, warn);

	return undefined;
}
