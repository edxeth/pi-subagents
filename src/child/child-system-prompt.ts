import { launchedPromptChanges } from "../launch-contract/child-launch-env.ts";
import { applySkillVisibilityToSkills, applySkillVisibilityToSystemPrompt } from "../launch/skills/skill-visibility.ts";
import { rendersFromPromptOptions, type SectionPromptEvent } from "../session/prompt-sections.ts";

const SUBAGENT_ROLE_SECTION = "subagent_role";

const ROLE =
	"You are a subagent. Your parent, an LLM agent session acting for the user, wrote your task. Your final assistant message is your result, so make it complete on its own.";

const BACKGROUND = "You run in the background, where the user cannot see you or answer you.";

const BACKGROUND_ASKS =
	"When you need to ask something, be it a question, a clarification or a decision, ask your parent, also where your instructions tell you to ask the user.";

const BACKGROUND_CANNOT_ASK =
	"You cannot ask anyone while you work: put an open question in your final message, also where your instructions tell you to ask the user.";

const INTERACTIVE = "You run interactively, in a terminal where the user can watch you and type to you.";

const INTERACTIVE_ASKS_BOTH =
	"When you need to ask something, you can ask both: the user directly, and your parent about the task it wrote.";

const INTERACTIVE_ASKS_USER = "When you need to ask something, ask the user directly; you cannot message your parent.";

const AUTO_EXIT =
	"This terminal closes when your turn ends, unless the user has typed in it, so ask the user with a tool that waits for the answer.";

const AUTO_EXIT_ASKS_PARENT = "Without such a tool, ask your parent.";

const AUTO_EXIT_CANNOT_ASK = "Without such a tool, put the question in your final message.";

export interface ChildRole {
	interactive: boolean;
	autoExit: boolean;
	reachesParent: boolean;
}

export function subagentRoleNote({ interactive, autoExit, reachesParent }: ChildRole) {
	if (!interactive) return [ROLE, BACKGROUND, reachesParent ? BACKGROUND_ASKS : BACKGROUND_CANNOT_ASK].join(" ");

	const asking = [ROLE, INTERACTIVE, reachesParent ? INTERACTIVE_ASKS_BOTH : INTERACTIVE_ASKS_USER];

	return (
		autoExit ? [...asking, AUTO_EXIT, reachesParent ? AUTO_EXIT_ASKS_PARENT : AUTO_EXIT_CANNOT_ASK] : asking
	).join(" ");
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

function composeChildSystemPrompt(systemPrompt: string, appendSystemPrompt: string | undefined, role: ChildRole) {
	const parts = [systemPrompt, appendSystemPrompt, subagentRoleNote(role)].filter((part): part is string => !!part);

	return { systemPrompt: parts.join("\n\n") };
}

function applyRenderedPromptOverrides(
	event: SectionPromptEvent,
	visibilitySpec: string | undefined,
	appendSystemPrompt: string | undefined,
	role: ChildRole,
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

	return composeChildSystemPrompt(systemPrompt, appendSystemPrompt, role);
}

function applyStructuredPromptOverrides(
	options: SectionPromptEvent["systemPromptOptions"],
	visibilitySpec: string | undefined,
	appendSystemPrompt: string | undefined,
	role: ChildRole,
	warn: (message: string) => void,
) {
	if (visibilitySpec) applySkillVisibilityToSkills(options.skills, visibilitySpec);

	options.contextFiles = options.contextFiles.map((file) => {
		const stripped = stripRootOnlyBlocks(file.content);

		if (stripped.unmatched) warn(unmatchedMarkerWarning(file.path));

		return { ...file, content: stripped.text };
	});

	options.sections[SUBAGENT_ROLE_SECTION] = subagentRoleNote(role);

	if (appendSystemPrompt) {
		options.appendSystemPrompt = options.appendSystemPrompt
			? `${options.appendSystemPrompt}\n\n${appendSystemPrompt}`
			: appendSystemPrompt;
	}
}

export function applyChildSystemPromptOverrides(
	event: SectionPromptEvent,
	role: ChildRole,
	warn: (message: string) => void,
) {
	const { skillVisibility: visibilitySpec, appendSystemPrompt } = launchedPromptChanges();

	if (!rendersFromPromptOptions(event)) {
		return applyRenderedPromptOverrides(event, visibilitySpec, appendSystemPrompt, role);
	}

	applyStructuredPromptOverrides(event.systemPromptOptions, visibilitySpec, appendSystemPrompt, role, warn);

	return undefined;
}
