import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { expandHomeDir } from "./process/env.ts";

export const PI_SUBAGENT_APPEND_SYSTEM_PROMPT = "PI_SUBAGENT_APPEND_SYSTEM_PROMPT";

export interface AppendSystemInheritanceInput {
	agentDir: string;
	inheritAppendSystem: boolean;
	systemPromptMode?: "append" | "replace";
	systemPrompt?: string;
	boundarySystemPrompt?: string;
}

export interface AppendSystemInheritancePlan {
	promptArgs: string[];
	env: Record<string, string>;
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

export function buildAppendSystemPromptEnv(input: Omit<AppendSystemInheritanceInput, "agentDir">) {
	const text = input.inheritAppendSystem ? generatedAppendTexts(input).join("\n\n") : "";

	return { [PI_SUBAGENT_APPEND_SYSTEM_PROMPT]: text };
}

export function buildAppendSystemInheritancePlan(input: AppendSystemInheritanceInput) {
	const system = systemPromptArgs(input);
	const env = buildAppendSystemPromptEnv(input);

	if (input.inheritAppendSystem) {
		return {
			promptArgs: [...system.args, "--append-system-prompt", agentDirPromptFile(input.agentDir, "APPEND_SYSTEM.md")],
			env,
			agentSystemPrompt: system.agentSystemPrompt,
		} satisfies AppendSystemInheritancePlan;
	}

	const appendTexts = generatedAppendTexts(input);

	const appendArgs = (appendTexts.length > 0 ? appendTexts : [""]).flatMap((text) => ["--append-system-prompt", text]);

	return {
		promptArgs: [...system.args, ...appendArgs],
		env,
		agentSystemPrompt: system.agentSystemPrompt,
	} satisfies AppendSystemInheritancePlan;
}
