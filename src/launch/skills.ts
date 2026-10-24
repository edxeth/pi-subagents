import { readFileSync } from "node:fs";
import {
	DefaultPackageManager,
	DefaultResourceLoader,
	SettingsManager,
	type Skill,
	stripFrontmatter,
} from "@earendil-works/pi-coding-agent";
import { getAgentConfigDir } from "../agents/definitions.ts";
import { parseSkillListEntries, serializeSkillVisibility, type SkillListEntry } from "./skill-visibility.ts";

type SkillAvailability = { mode: "all" } | { mode: "none" } | { mode: "only"; names: string[]; skills: Skill[] };

export interface SkillLaunchPlan {
	availability: SkillAvailability;
	injectNames: string[];
	injectSkills: Skill[];
	betterSkillsActive: boolean;
	launchArgs: string[];
	/** Serialized `name=auto|manual` annotations forwarded to the child. */
	visibilitySpec: string;
}

function splitSkillNames(entries: SkillListEntry[]): string[] {
	return entries.map((entry) => entry.name);
}

function includesBetterSkills(values: Array<string | undefined>): boolean {
	return values.some((value) => value?.includes("pi-better-skills"));
}

async function resolveExtensionSkillResources(
	cwd: string,
	agentDir: string,
	settingsManager: SettingsManager,
	extensionSpecs: string[] | undefined,
): Promise<{ additionalSkillPaths: string[]; betterSkillsActive: boolean }> {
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

/**
 * The skills Pi discovers at `cwd`. `projectTrusted` undefined keeps Pi's
 * default (project-local files count as trusted); a boolean applies the trust
 * a child is launched with (`--approve` / `--no-approve`).
 */
async function discoverSkills(
	cwd: string,
	agentDir = getAgentConfigDir(),
	extensionSpecs?: string[],
	projectTrusted?: boolean,
): Promise<{ skills: Skill[]; betterSkillsActive: boolean }> {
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

function resolveSkillNames(names: string[], skills: Skill[]): Skill[] {
	const byName = new Map(skills.map((skill) => [skill.name, skill]));
	const missing = names.filter((name) => !byName.has(name));

	if (missing.length > 0) {
		throw new Error(`Unknown skill${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`);
	}

	return pickSkillsByName(names, byName);
}

/** Skills for `names`, in order; callers have already rejected names missing from `byName`. */
function pickSkillsByName(names: string[], byName: Map<string, Skill>): Skill[] {
	return names.flatMap((name) => {
		const skill = byName.get(name);

		return skill ? [skill] : [];
	});
}

function resolveAvailability(entries: SkillListEntry[], skills: Skill[]): SkillAvailability {
	const names = splitSkillNames(entries);

	if (names.length === 0 || (names.length === 1 && names[0] === "all")) {
		return { mode: "all" };
	}

	if (names.length === 1 && names[0] === "none") return { mode: "none" };

	if (names.includes("all") || names.includes("none")) {
		throw new Error("Use `skills: all`, `skills: none`, or a comma-separated skill name list; do not mix these forms.");
	}

	return {
		mode: "only",
		names,
		skills: resolveSkillNames(names, skills),
	};
}

/** inject-skills never carries visibility annotations; annotations belong in the skills list. */
function assertPlainInjectEntries(injectEntries: SkillListEntry[]): void {
	const annotated = injectEntries.filter((entry) => entry.visibility);

	if (annotated.length > 0) {
		throw new Error(
			`inject-skills does not accept visibility annotations (got "${annotated
				.map((entry) => `${entry.name}=${entry.visibility}`)
				.join(", ")}"). Put them in the skills list instead.`,
		);
	}
}

/** Resolve names inside the allowlist the skills list established; errors keep their exact wording. */
function resolveInjectSkillsWithinAllowlist(
	names: string[],
	allowlist: Extract<SkillAvailability, { mode: "only" }>,
): Skill[] {
	const byName = new Map(allowlist.skills.map((skill) => [skill.name, skill]));
	const blocked = names.filter((name) => !byName.has(name));

	if (blocked.length > 0) {
		throw new Error(`Cannot inject unavailable skill${blocked.length === 1 ? "" : "s"}: ${blocked.join(", ")}`);
	}

	return pickSkillsByName(names, byName);
}

function resolveInjectSkills(
	injectEntries: SkillListEntry[],
	availability: SkillAvailability,
	skills: Skill[],
): Skill[] {
	assertPlainInjectEntries(injectEntries);

	const names = splitSkillNames(injectEntries);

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

export async function buildSkillLaunchPlan(
	rawSkills: string | undefined,
	rawInjectSkills: string | undefined,
	cwd: string,
	agentDir?: string,
	extensionSpecs?: string[],
): Promise<SkillLaunchPlan> {
	const skillEntries = parseSkillListEntries(rawSkills);
	const skillNames = splitSkillNames(skillEntries);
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
		};
	}

	if (noInject && skillNames.length === 1 && skillNames[0] === "none") {
		return {
			availability: { mode: "none" },
			injectNames: [],
			injectSkills: [],
			betterSkillsActive: false,
			launchArgs: ["--no-skills"],
			visibilitySpec: "",
		};
	}

	const discovered = await discoverSkills(cwd, agentDir, extensionSpecs);
	const availability = resolveAvailability(skillEntries, discovered.skills);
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
	};
}

/** Where a child would discover its skills, and with which project trust. */
export interface SkillDiscoverySource {
	cwd: string;
	agentDir: string | undefined;
	extensionSpecs: string[] | undefined;
	projectTrusted: boolean;
}

/**
 * Skill args that give a child running in another folder the skills Pi would
 * discover at `source`. Only `skills: all` (or no `skills` field) depends on
 * the child's cwd: Pi discovers project skills from it. That selection is
 * resolved at the source and passed as `--no-skills` plus one `--skill <file>`
 * per skill; `--no-skills` disables Pi's own discovery, and explicit `--skill`
 * paths still load. Agent-dir and package skills are part of the resolved list,
 * so they are not dropped; Pi skips a file it already loaded (an `extensions:`
 * package skill), so none is duplicated. Skills an extension adds at runtime
 * are not affected by `--no-skills`. `none` and allowlists already pass
 * explicit args and are returned unchanged.
 */
export async function buildSourceSkillLaunchArgs(
	plan: Pick<SkillLaunchPlan, "availability" | "launchArgs">,
	source: SkillDiscoverySource,
): Promise<string[]> {
	if (plan.availability.mode !== "all") return plan.launchArgs;

	const discovered = await discoverSkills(source.cwd, source.agentDir, source.extensionSpecs, source.projectTrusted);

	return ["--no-skills", ...discovered.skills.flatMap((skill) => ["--skill", skill.filePath])];
}

function formatSkillContext(skill: Skill, workspace: string): string {
	return `<skill_context>\n  <skill_dir>${skill.baseDir}</skill_dir>\n  <workspace_dir>${workspace}</workspace_dir>\n\n  <path_policy>\n    Relative file references in this SKILL.md normally resolve from skill_dir when they exist there.\n    Plain workspace commands like git status and bun test usually run in the workspace unless instructed otherwise.\n    Use $PI_SKILL_DIR/path for explicit bundled skill files.\n    Use $PI_WORKSPACE/path for explicit workspace/project files.\n  </path_policy>\n</skill_context>`;
}

export function formatInjectedSkills(skills: Skill[], workspace: string, betterSkillsActive: boolean): string {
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
