import { readFileSync } from "node:fs";
import {
	DefaultPackageManager,
	DefaultResourceLoader,
	SettingsManager,
	type Skill,
	stripFrontmatter,
} from "@earendil-works/pi-coding-agent";
import { getAgentConfigDir } from "../agents/definitions.ts";
import {
	PROJECT_SKILLS_SELECTOR,
	parseSkillListEntries,
	serializeSkillVisibility,
	type SkillListEntry,
} from "./skill-visibility.ts";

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

function includesBetterSkills(values: Array<string | undefined>) {
	return values.some((value) => value?.includes("pi-better-skills"));
}

async function resolveExtensionSkillResources(
	cwd: string,
	agentDir: string,
	settingsManager: SettingsManager,
	extensionSpecs: string[] | undefined,
) {
	const packageManager = new DefaultPackageManager({
		cwd,
		agentDir,
		settingsManager,
	});

	if (extensionSpecs === undefined) {
		const resolved = await packageManager.resolve();

		return {
			additionalSkillPaths: [],
			betterSkillsActive: resolved.extensions.some(
				(extension) => extension.enabled && includesBetterSkills([extension.path, extension.metadata.source]),
			),
		};
	}

	if (extensionSpecs.length === 0) {
		return { additionalSkillPaths: [], betterSkillsActive: false };
	}

	const resolved = await packageManager.resolveExtensionSources(extensionSpecs, {
		temporary: true,
	});

	return {
		additionalSkillPaths: resolved.skills.filter((skill) => skill.enabled).map((skill) => skill.path),
		betterSkillsActive: resolved.extensions.some(
			(extension) => extension.enabled && includesBetterSkills([extension.path, extension.metadata.source]),
		),
	};
}

async function discoverSkills(
	cwd: string,
	agentDir = getAgentConfigDir(),
	extensionSpecs?: string[],
	projectTrusted?: boolean,
) {
	const settingsManager = SettingsManager.create(
		cwd,
		agentDir,
		projectTrusted === undefined ? undefined : { projectTrusted },
	);

	const extensionResources = await resolveExtensionSkillResources(cwd, agentDir, settingsManager, extensionSpecs);

	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		additionalSkillPaths: extensionResources.additionalSkillPaths,
		noExtensions: true,
	});

	await loader.reload();

	return {
		skills: loader.getSkills().skills,
		betterSkillsActive: extensionResources.betterSkillsActive,
	};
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

	const named = resolveSkillNames(
		names.filter((name) => name !== PROJECT_SKILLS_SELECTOR),
		skills,
	);

	const namedByName = new Map(named.map((skill) => [skill.name, skill]));
	const expanded = new Map<string, Skill>();

	for (const name of names) {
		const entrySkills = name === PROJECT_SKILLS_SELECTOR ? projectSkills : pickSkillsByName([name], namedByName);

		for (const skill of entrySkills) if (!expanded.has(skill.name)) expanded.set(skill.name, skill);
	}

	return [...expanded.values()];
}

function resolveAvailability(entries: SkillListEntry[], skills: Skill[], projectSkills: Skill[]) {
	const names = splitSkillNames(entries);

	if (names.length === 0 || (names.length === 1 && names[0] === "all")) {
		return { mode: "all" } satisfies SkillAvailability;
	}

	if (names.length === 1 && names[0] === "none") return { mode: "none" } satisfies SkillAvailability;

	if (names.includes("all") || names.includes("none")) {
		throw new Error("Use `skills: all`, `skills: none`, or a comma-separated skill name list; do not mix these forms.");
	}

	const expanded = expandAllowlist(names, skills, projectSkills);

	return {
		mode: "only",
		names: expanded.map((skill) => skill.name),
		skills: expanded,
	} satisfies SkillAvailability;
}

function assertPlainInjectEntries(injectEntries: SkillListEntry[]) {
	const annotated = injectEntries.filter((entry) => entry.visibility);

	if (annotated.length > 0) {
		throw new Error(
			`inject-skills does not accept visibility annotations (got "${annotated
				.map((entry) => `${entry.name}=${entry.visibility}`)
				.join(", ")}"). Put them in the skills list instead.`,
		);
	}
}

function resolveInjectSkillsWithinAllowlist(names: string[], allowlist: Extract<SkillAvailability, { mode: "only" }>) {
	const byName = new Map(allowlist.skills.map((skill) => [skill.name, skill]));
	const blocked = names.filter((name) => !byName.has(name));

	if (blocked.length > 0) {
		throw new Error(`Cannot inject unavailable skill${blocked.length === 1 ? "" : "s"}: ${blocked.join(", ")}`);
	}

	return pickSkillsByName(names, byName);
}

function resolveInjectSkills(injectEntries: SkillListEntry[], availability: SkillAvailability, skills: Skill[]) {
	assertPlainInjectEntries(injectEntries);

	const names = splitSkillNames(injectEntries);

	if (names.some(isSelector)) {
		throw new Error(
			`inject-skills does not accept selectors (got "${names.filter(isSelector).join(", ")}"). Name each skill to inject.`,
		);
	}

	if (names.length === 0 || (names.length === 1 && names[0] === "none")) return [];

	if (names.includes("all") || names.includes("none")) {
		throw new Error("Use `inject-skills: none` or a comma-separated skill name list.");
	}

	if (availability.mode === "none") {
		throw new Error("Cannot inject skills when `skills: none` disables skill loading.");
	}

	if (availability.mode === "only") return resolveInjectSkillsWithinAllowlist(names, availability);

	return resolveSkillNames(names, skills);
}

async function discoverProjectSkills(
	trustedSkills: Skill[],
	cwd: string,
	agentDir: string | undefined,
	extensionSpecs: string[] | undefined,
	projectTrusted: boolean,
) {
	const skills = projectTrusted ? trustedSkills : (await discoverSkills(cwd, agentDir, extensionSpecs, false)).skills;

	return skills.filter((skill) => skill.sourceInfo.scope === "project");
}

export async function buildSkillLaunchPlan(
	rawSkills: string | undefined,
	rawInjectSkills: string | undefined,
	cwd: string,
	agentDir?: string,
	extensionSpecs?: string[],
	projectTrusted?: boolean,
) {
	const skillEntries = parseSkillListEntries(rawSkills);
	const skillNames = splitSkillNames(skillEntries);

	assertKnownSelectors(skillNames);
	const injectEntries = parseSkillListEntries(rawInjectSkills);
	const injectNamesInput = splitSkillNames(injectEntries);
	const noInject = injectNamesInput.length === 0 || (injectNamesInput.length === 1 && injectNamesInput[0] === "none");

	if (noInject && (skillNames.length === 0 || (skillNames.length === 1 && skillNames[0] === "all"))) {
		return {
			availability: { mode: "all" },
			injectNames: [],
			injectSkills: [],
			betterSkillsActive: false,
			launchArgs: [],
			visibilitySpec: "",
		} satisfies SkillLaunchPlan;
	}

	if (noInject && skillNames.length === 1 && skillNames[0] === "none") {
		return {
			availability: { mode: "none" },
			injectNames: [],
			injectSkills: [],
			betterSkillsActive: false,
			launchArgs: ["--no-skills"],
			visibilitySpec: "",
		} satisfies SkillLaunchPlan;
	}

	const discovered = await discoverSkills(cwd, agentDir, extensionSpecs);
	let projectSkills: Skill[] = [];

	if (skillNames.includes(PROJECT_SKILLS_SELECTOR)) {
		if (projectTrusted === undefined) {
			throw new Error(`Cannot expand ${PROJECT_SKILLS_SELECTOR} without the child's project trust.`);
		}

		projectSkills = await discoverProjectSkills(discovered.skills, cwd, agentDir, extensionSpecs, projectTrusted);
	}

	const availability = resolveAvailability(skillEntries, discovered.skills, projectSkills);
	const injectSkills = resolveInjectSkills(injectEntries, availability, discovered.skills);
	const injectNames = injectSkills.map((skill) => skill.name);
	const launchArgs: string[] = [];

	if (availability.mode === "none") launchArgs.push("--no-skills");

	if (availability.mode === "only") {
		launchArgs.push("--no-skills");

		for (const skill of availability.skills) launchArgs.push("--skill", skill.filePath);
	}

	return {
		availability,
		injectNames,
		injectSkills,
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

	const discovered = await discoverSkills(source.cwd, source.agentDir, source.extensionSpecs, source.projectTrusted);

	return ["--no-skills", ...discovered.skills.flatMap((skill) => ["--skill", skill.filePath])];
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
