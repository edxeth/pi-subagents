import { readFileSync } from "node:fs";
import { type Skill, stripFrontmatter } from "@earendil-works/pi-coding-agent";
import { discoverPlanningSkills } from "./skill-discovery.ts";
import {
	ALL_SKILLS,
	NO_SKILLS,
	PROJECT_SKILLS_SELECTOR,
	parseSkillListEntries,
	serializeSkillVisibility,
	type SkillListEntry,
} from "./skill-visibility.ts";

type SkillSelection = { mode: "all" } | { mode: "none" } | { mode: "only"; names: string[] };

type SkillAvailability = { mode: "all" } | { mode: "none" } | { mode: "only"; names: string[]; skills: Skill[] };

export interface SkillLaunchPlan {
	availability: SkillAvailability;
	injectNames: string[];
	injectSkills: Skill[];
	betterSkillsActive: boolean;
	launchArgs: string[];
	visibilitySpec: string;
}

function splitSkillNames(entries: SkillListEntry[]) {
	return entries.map((entry) => entry.name);
}

function resolveSkillNames(names: string[], skills: Skill[]) {
	const byName = new Map(skills.map((skill) => [skill.name, skill]));
	const missing = names.filter((name) => !byName.has(name));

	if (missing.length > 0) {
		throw new Error(`Unknown skill${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`);
	}

	return pickSkillsByName(names, byName);
}

function pickSkillsByName(names: string[], byName: Map<string, Skill>) {
	return names.flatMap((name) => {
		const skill = byName.get(name);

		return skill ? [skill] : [];
	});
}

function isSelector(name: string) {
	return name.startsWith("@");
}

function assertKnownSelectors(names: string[]) {
	const unknown = names.filter((name) => isSelector(name) && name !== PROJECT_SKILLS_SELECTOR);

	if (unknown.length > 0) {
		throw new Error(
			`Unknown skills selector${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}. The only selector is ${PROJECT_SKILLS_SELECTOR}.`,
		);
	}
}

function expandAllowlist(names: string[], skills: Skill[], projectSkills: Skill[]) {
	if (!names.includes(PROJECT_SKILLS_SELECTOR)) return resolveSkillNames(names, skills);

	const namedNames = names.filter((name) => name !== PROJECT_SKILLS_SELECTOR);
	const trustedNames = new Set(skills.map((skill) => skill.name));

	const named = resolveSkillNames(namedNames, [
		...skills,
		...projectSkills.filter((skill) => !trustedNames.has(skill.name)),
	]);

	const namedByName = new Map(named.map((skill) => [skill.name, skill]));
	const expanded = new Map<string, Skill>();

	for (const name of names) {
		const entrySkills =
			name === PROJECT_SKILLS_SELECTOR
				? projectSkills.filter((skill) => !namedByName.has(skill.name))
				: pickSkillsByName([name], namedByName);

		for (const skill of entrySkills) if (!expanded.has(skill.name)) expanded.set(skill.name, skill);
	}

	return [...expanded.values()];
}

function isKeyword(name: string) {
	return name === ALL_SKILLS || name === NO_SKILLS;
}

function selectSkills(names: string[]) {
	if (names.length === 0 || (names.length === 1 && names[0] === ALL_SKILLS)) {
		return { mode: "all" } satisfies SkillSelection;
	}

	if (names.length === 1 && names[0] === NO_SKILLS) return { mode: "none" } satisfies SkillSelection;

	if (names.some(isKeyword)) {
		throw new Error("Use `skills: all`, `skills: none`, or a comma-separated skill name list; do not mix these forms.");
	}

	return { mode: "only", names } satisfies SkillSelection;
}

function selectInjectNames(entries: SkillListEntry[], selection: SkillSelection) {
	const annotated = entries.filter((entry) => entry.visibility);

	if (annotated.length > 0) {
		throw new Error(
			`inject-skills does not accept visibility annotations (got "${annotated
				.map((entry) => `${entry.name}=${entry.visibility}`)
				.join(", ")}"). Put them in the skills list instead.`,
		);
	}

	const names = splitSkillNames(entries);

	if (names.some(isSelector)) {
		throw new Error(
			`inject-skills does not accept selectors (got "${names.filter(isSelector).join(", ")}"). Name each skill to inject.`,
		);
	}

	if (names.length === 0 || (names.length === 1 && names[0] === NO_SKILLS)) return [];

	if (names.some(isKeyword)) {
		throw new Error("Use `inject-skills: none` or a comma-separated skill name list.");
	}

	if (selection.mode === "none") {
		throw new Error("Cannot inject skills when `skills: none` disables skill loading.");
	}

	return names;
}

function resolveInjectSkills(names: string[], availability: SkillAvailability, skills: Skill[]) {
	if (availability.mode !== "only") return resolveSkillNames(names, skills);

	const byName = new Map(availability.skills.map((skill) => [skill.name, skill]));
	const blocked = names.filter((name) => !byName.has(name));

	if (blocked.length > 0) {
		throw new Error(`Cannot inject unavailable skill${blocked.length === 1 ? "" : "s"}: ${blocked.join(", ")}`);
	}

	return pickSkillsByName(names, byName);
}

async function discoverProjectDirectorySkills(cwd: string, agentDir: string | undefined) {
	const discovered = await discoverPlanningSkills({ cwd, agentDir, extensionSpecs: [], project: "directories" });

	return discovered.skills.filter((skill) => skill.sourceInfo.scope === "project");
}

function onlySkillsArgs(skills: Skill[]) {
	return ["--no-skills", ...skills.flatMap((skill) => ["--skill", skill.filePath])];
}

export async function buildSkillLaunchPlan(
	rawSkills: string | undefined,
	rawInjectSkills: string | undefined,
	cwd: string,
	agentDir: string | undefined,
	extensionSpecs: string[] | undefined,
	projectTrusted: boolean,
) {
	const skillEntries = parseSkillListEntries(rawSkills);
	const skillNames = splitSkillNames(skillEntries);

	assertKnownSelectors(skillNames);
	const injectEntries = parseSkillListEntries(rawInjectSkills);
	const selection = selectSkills(skillNames);
	const injectNames = selectInjectNames(injectEntries, selection);

	if (selection.mode !== "only" && injectNames.length === 0) {
		return {
			availability: selection,
			injectNames,
			injectSkills: [],
			betterSkillsActive: false,
			launchArgs: selection.mode === "none" ? onlySkillsArgs([]) : [],
			visibilitySpec: "",
		} satisfies SkillLaunchPlan;
	}

	const discovered = await discoverPlanningSkills({
		cwd,
		agentDir,
		extensionSpecs,
		project: projectTrusted ? "trusted" : "none",
	});

	let availability: SkillAvailability = { mode: "all" };
	let launchArgs: string[] = [];

	if (selection.mode === "only") {
		const projectSkills = selection.names.includes(PROJECT_SKILLS_SELECTOR)
			? await discoverProjectDirectorySkills(cwd, agentDir)
			: [];

		const skills = expandAllowlist(selection.names, discovered.skills, projectSkills);
		availability = { mode: "only", names: skills.map((skill) => skill.name), skills };
		launchArgs = onlySkillsArgs(skills);
	}

	return {
		availability,
		injectNames,
		injectSkills: resolveInjectSkills(injectNames, availability, discovered.skills),
		betterSkillsActive: discovered.betterSkillsActive,
		launchArgs,
		visibilitySpec: serializeSkillVisibility(skillEntries),
	} satisfies SkillLaunchPlan;
}

export interface SkillDiscoverySource {
	cwd: string;
	agentDir: string | undefined;
	extensionSpecs: string[] | undefined;
	projectTrusted: boolean;
}

export async function buildSourceSkillLaunchArgs(
	plan: Pick<SkillLaunchPlan, "availability" | "launchArgs">,
	source: SkillDiscoverySource,
) {
	if (plan.availability.mode !== "all") return plan.launchArgs;

	const discovered = await discoverPlanningSkills({
		cwd: source.cwd,
		agentDir: source.agentDir,
		extensionSpecs: source.extensionSpecs,
		project: source.projectTrusted ? "trusted" : "none",
	});

	return onlySkillsArgs(discovered.skills);
}

function formatSkillContext(skill: Skill, workspace: string) {
	return `<skill_context>\n  <skill_dir>${skill.baseDir}</skill_dir>\n  <workspace_dir>${workspace}</workspace_dir>\n\n  <path_policy>\n    Relative file references in this SKILL.md normally resolve from skill_dir when they exist there.\n    Plain workspace commands like git status and bun test usually run in the workspace unless instructed otherwise.\n    Use $PI_SKILL_DIR/path for explicit bundled skill files.\n    Use $PI_WORKSPACE/path for explicit workspace/project files.\n  </path_policy>\n</skill_context>`;
}

export function formatInjectedSkills(skills: Skill[], workspace: string, betterSkillsActive: boolean) {
	return skills
		.map((skill) => {
			const body = stripFrontmatter(readFileSync(skill.filePath, "utf8")).trim();

			const prefix = betterSkillsActive
				? formatSkillContext(skill, workspace)
				: `References are relative to ${skill.baseDir}.`;

			return `<skill name="${skill.name}">\n${prefix}\n\n${body}\n</skill>`;
		})
		.join("\n\n");
}
