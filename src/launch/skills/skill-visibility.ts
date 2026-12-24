import { formatSkillsForPrompt, type Skill } from "@earendil-works/pi-coding-agent";

export const PI_SUBAGENT_SKILL_VISIBILITY = "PI_SUBAGENT_SKILL_VISIBILITY";

export const PROJECT_SKILLS_SELECTOR = "@project";

export type SkillFileReadTool = "read" | "bash";

type SkillVisibility = "auto" | "manual";

export interface SkillListEntry {
	name: string;
	visibility?: SkillVisibility;
}

function splitSkillToken(trimmed: string) {
	const separator = trimmed.indexOf("=");
	const name = separator === -1 ? trimmed : trimmed.slice(0, separator);

	return { name, annotation: separator === -1 ? null : trimmed.slice(separator + 1) };
}

function validatedAnnotation(name: string, annotation: string | null, trimmed: string) {
	if (annotation === null) return null;

	if (annotation !== "auto" && annotation !== "manual") {
		throw new Error(`Invalid skill visibility annotation "${annotation}" in "${trimmed}". Use "=auto" or "=manual".`);
	}

	if (name === "all" || name === "none" || name === PROJECT_SKILLS_SELECTOR) {
		throw new Error(`Visibility annotations are only valid on named skills in an allowlist (got "${trimmed}").`);
	}

	return annotation;
}

function assertConsistentAnnotation(
	seen: Map<string, SkillVisibility | null>,
	name: string,
	annotation: SkillVisibility | null,
) {
	if (seen.has(name) && (seen.get(name) ?? null) !== annotation) {
		throw new Error(`Conflicting visibility annotations for skill "${name}".`);
	}
}

export function parseSkillListEntries(raw: string | undefined) {
	if (!raw?.trim()) return [];
	const entries: SkillListEntry[] = [];
	const seen = new Map<string, SkillVisibility | null>();

	for (const token of raw.split(",")) {
		const trimmed = token.trim();

		if (!trimmed) continue;
		const { name, annotation: rawAnnotation } = splitSkillToken(trimmed);

		if (!name) throw new Error(`Invalid skills entry: "${trimmed}".`);
		const annotation = validatedAnnotation(name, rawAnnotation, trimmed);

		assertConsistentAnnotation(seen, name, annotation);

		seen.set(name, annotation);
		entries.push(annotation ? { name, visibility: annotation } : { name });
	}

	return entries;
}

export function serializeSkillVisibility(entries: SkillListEntry[]) {
	return entries.flatMap((entry) => (entry.visibility ? [`${entry.name}=${entry.visibility}`] : [])).join(",");
}

export function getSkillVisibilitySpec(rawSkills: string | undefined) {
	try {
		return serializeSkillVisibility(parseSkillListEntries(rawSkills));
	} catch {
		return "";
	}
}

function parseVisibilitySpec(raw: string) {
	const map = new Map<string, SkillVisibility>();

	for (const token of raw.split(",")) {
		const trimmed = token.trim();

		if (!trimmed) continue;
		const separator = trimmed.indexOf("=");

		if (separator === -1) continue;
		const name = trimmed.slice(0, separator);
		const value = trimmed.slice(separator + 1);

		if (!name || (value !== "auto" && value !== "manual")) continue;
		map.set(name, value);
	}

	return map;
}

const flagsBeforeFirstCorrection = new WeakMap<Skill, boolean>();

function captureOriginalFlags(skills: Skill[]) {
	for (const skill of skills) {
		if (!flagsBeforeFirstCorrection.has(skill)) flagsBeforeFirstCorrection.set(skill, skill.disableModelInvocation);
	}
}

function renderOriginalSection(skills: Skill[], fileReadTool: SkillFileReadTool) {
	const hasCached = skills.some((skill) => flagsBeforeFirstCorrection.has(skill));

	if (!hasCached) return formatSkillsForPrompt(skills, fileReadTool);

	return formatSkillsForPrompt(
		skills.map((skill) => {
			const original = flagsBeforeFirstCorrection.get(skill);

			return original === undefined ? skill : { ...skill, disableModelInvocation: original };
		}),
		fileReadTool,
	);
}

function applyVisibilityAnnotations(skills: Skill[], annotations: Map<string, SkillVisibility>) {
	for (const skill of skills) {
		const annotation = annotations.get(skill.name);

		if (!annotation) continue;
		const hidden = annotation === "manual";

		if (skill.disableModelInvocation === hidden) continue;
		skill.disableModelInvocation = hidden;
	}
}

export function applySkillVisibilityToSkills(skills: Skill[], rawVisibility: string) {
	applyVisibilityAnnotations(skills, parseVisibilitySpec(rawVisibility));
}

function replaceExactSkillSection(systemPrompt: string, current: string, next: string) {
	if (!current) return undefined;

	if (!systemPrompt.includes(current)) return undefined;

	return systemPrompt.replaceAll(current, () => next);
}

function replaceDriftedSkillSections(systemPrompt: string, next: string) {
	const section =
		/(?:\n\nThe following skills provide specialized instructions for specific tasks\.\n[^\n]*\n[^\n]*\n\n)?<available_skills>[\s\S]*?<\/available_skills>/g;

	if (section.test(systemPrompt)) {
		return systemPrompt.replace(section, () => next);
	}

	return next ? `${systemPrompt}${next}` : systemPrompt;
}

function reconcileSkillSections(
	systemPrompt: string,
	current: string,
	next: string,
	skillFileTool: SkillFileReadTool | undefined,
) {
	if (current === next) return systemPrompt;
	const exactReplacement = replaceExactSkillSection(systemPrompt, current, next);

	if (exactReplacement !== undefined) return exactReplacement;

	if (!skillFileTool) return systemPrompt;

	return replaceDriftedSkillSections(systemPrompt, next);
}

export function applySkillVisibilityToSystemPrompt(
	systemPrompt: string,
	skills: Skill[],
	rawVisibility: string,
	skillFileTool?: SkillFileReadTool,
) {
	const annotations = parseVisibilitySpec(rawVisibility);

	if (annotations.size === 0) return systemPrompt;
	captureOriginalFlags(skills);
	const renderTool = skillFileTool ?? "read";
	const current = renderOriginalSection(skills, renderTool);
	applyVisibilityAnnotations(skills, annotations);
	const next = formatSkillsForPrompt(skills, renderTool);

	return reconcileSkillSections(systemPrompt, current, next, skillFileTool);
}
