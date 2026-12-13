import type { BeforeAgentStartEvent } from "@earendil-works/pi-coding-agent";
import { rendersFromPromptOptions } from "./child-system-prompt.ts";

type SectionPromptEvent = Pick<BeforeAgentStartEvent, "systemPrompt" | "systemPromptOptions">;

function wrapAsPiRendersSection(name: string, content: string) {
	return `<${name}>\n${content}\n</${name}>`;
}

function appendSections(prompt: string, sections: Readonly<Record<string, string | undefined>>) {
	const rendered = Object.entries(sections).flatMap(([name, content]) =>
		content ? [wrapAsPiRendersSection(name, content)] : [],
	);

	return [prompt, ...rendered].join("\n\n");
}

export function applyPromptSections(
	event: SectionPromptEvent,
	sections: Readonly<Record<string, string | undefined>>,
	forcedPrompt?: string,
) {
	const structured = rendersFromPromptOptions(event);

	if (structured) {
		for (const [name, content] of Object.entries(sections)) {
			if (content) event.systemPromptOptions.sections[name] = content;
			else delete event.systemPromptOptions.sections[name];
		}
	}

	if (forcedPrompt !== undefined) return { systemPrompt: appendSections(forcedPrompt, sections) };

	if (structured || !Object.values(sections).some(Boolean)) return undefined;

	return { systemPrompt: appendSections(event.systemPrompt, sections) };
}
