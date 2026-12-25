import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";
import { CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT } from "./context-boundary.ts";
import { expandHomeDir } from "./process/env.ts";

type PromptMetadata = Pick<
	StoredSubagentLaunchMetadata,
	"inheritAppendSystem" | "systemPromptMode" | "systemPrompt" | "boundarySystemPrompt"
>;

export interface AppendSystemInheritancePlan {
	promptArgs: string[];
	agentSystemPrompt: string | undefined;
}

// WARNING: Pi skips its discovery for a prompt flag that is present, also when its text is empty.
const NO_PROMPT_TEXT = "";

// WARNING: a trusted project's .pi/SYSTEM.md and .pi/APPEND_SYSTEM.md win Pi's discovery, so a child always names its prompt files.
function agentDirPromptFile(agentDir: string, name: "SYSTEM.md" | "APPEND_SYSTEM.md") {
	const path = resolve(join(expandHomeDir(agentDir), name));

	return existsSync(path) ? path : NO_PROMPT_TEXT;
}

function generatedAppendTexts(metadata: PromptMetadata | undefined) {
	return [
		metadata?.systemPromptMode === "append" ? metadata.systemPrompt : undefined,
		metadata?.boundarySystemPrompt ? CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT : undefined,
	].filter((text): text is string => !!text);
}

export function launchedAppendSystemPrompt(metadata: PromptMetadata | undefined) {
	return metadata?.inheritAppendSystem ? generatedAppendTexts(metadata).join("\n\n") : "";
}

function appendPromptValues(agentDir: string, metadata: PromptMetadata | undefined) {
	if (metadata?.inheritAppendSystem) return [agentDirPromptFile(agentDir, "APPEND_SYSTEM.md")];
	const texts = generatedAppendTexts(metadata);

	return texts.length > 0 ? texts : [NO_PROMPT_TEXT];
}

export function buildAppendSystemInheritancePlan(agentDir: string, metadata: PromptMetadata | undefined) {
	const agentSystemPrompt = (metadata?.systemPromptMode === "replace" && metadata.systemPrompt) || undefined;

	return {
		promptArgs: [
			"--system-prompt",
			agentSystemPrompt ?? agentDirPromptFile(agentDir, "SYSTEM.md"),
			...appendPromptValues(agentDir, metadata).flatMap((value) => ["--append-system-prompt", value]),
		],
		agentSystemPrompt,
	} satisfies AppendSystemInheritancePlan;
}
