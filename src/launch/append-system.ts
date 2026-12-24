import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT } from "./context-boundary.ts";
import { expandHomeDir } from "./process/env.ts";

export interface AppendSystemInheritanceInput {
	agentDir: string;
	inheritAppendSystem: boolean;
	systemPromptMode?: "append" | "replace";
	systemPrompt?: string;
	boundarySystemPrompt?: string;
}

export interface AppendSystemInheritancePlan {
	promptArgs: string[];
	inheritedAppendText: string;
	agentSystemPrompt: string | undefined;
}

// WARNING: a trusted project's .pi/SYSTEM.md and .pi/APPEND_SYSTEM.md win Pi's discovery, so a child always names its prompt files.
function agentDirPromptFile(agentDir: string, name: "SYSTEM.md" | "APPEND_SYSTEM.md") {
	const path = resolve(join(expandHomeDir(agentDir), name));

	return existsSync(path) ? path : "";
}

function systemPromptArgs(input: AppendSystemInheritanceInput) {
	const agentSystemPrompt = input.systemPromptMode === "replace" && input.systemPrompt ? input.systemPrompt : undefined;

	return {
		agentSystemPrompt,
		args: ["--system-prompt", agentSystemPrompt ?? agentDirPromptFile(input.agentDir, "SYSTEM.md")],
	};
}

function generatedAppendTexts(input: Omit<AppendSystemInheritanceInput, "agentDir">) {
	return [input.systemPromptMode === "append" ? input.systemPrompt : undefined, input.boundarySystemPrompt].filter(
		(value): value is string => !!value,
	);
}

function inheritedAppendText(input: Omit<AppendSystemInheritanceInput, "agentDir">) {
	return input.inheritAppendSystem ? generatedAppendTexts(input).join("\n\n") : "";
}

export function launchedAppendSystemPrompt(
	metadata:
		| {
				inheritAppendSystem?: boolean;
				systemPromptMode?: "append" | "replace";
				systemPrompt?: string;
				boundarySystemPrompt?: boolean;
		  }
		| undefined,
) {
	return inheritedAppendText({
		inheritAppendSystem: metadata?.inheritAppendSystem === true,
		systemPromptMode: metadata?.systemPromptMode,
		systemPrompt: metadata?.systemPrompt,
		boundarySystemPrompt: metadata?.boundarySystemPrompt ? CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT : undefined,
	});
}

export function buildAppendSystemInheritancePlan(input: AppendSystemInheritanceInput) {
	const system = systemPromptArgs(input);
	const appendText = inheritedAppendText(input);

	if (input.inheritAppendSystem) {
		return {
			promptArgs: [...system.args, "--append-system-prompt", agentDirPromptFile(input.agentDir, "APPEND_SYSTEM.md")],
			inheritedAppendText: appendText,
			agentSystemPrompt: system.agentSystemPrompt,
		} satisfies AppendSystemInheritancePlan;
	}

	const appendTexts = generatedAppendTexts(input);

	const appendArgs = (appendTexts.length > 0 ? appendTexts : [""]).flatMap((text) => ["--append-system-prompt", text]);

	return {
		promptArgs: [...system.args, ...appendArgs],
		inheritedAppendText: appendText,
		agentSystemPrompt: system.agentSystemPrompt,
	} satisfies AppendSystemInheritancePlan;
}
