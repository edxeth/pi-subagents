import {
	DefaultPackageManager,
	loadSkills,
	type PackageSource,
	type ResolvedResource,
	SettingsManager,
	type Skill,
} from "@earendil-works/pi-coding-agent";
import { getAgentConfigDir } from "../../agents/definitions.ts";
import {
	createInstalledPackageLookup,
	isBuiltinSource,
	isRemotePackageSource,
	parsePackageEntry,
} from "../installed-packages.ts";

export type PlanningProjectScope = "none" | "directories" | "trusted";

export interface PlanningSkillDiscovery {
	cwd: string;
	agentDir: string | undefined;
	extensionSpecs: string[] | undefined;
	project: PlanningProjectScope;
}

type SettingsStorage = Parameters<typeof SettingsManager.fromStorage>[0];

type Settings = ReturnType<SettingsManager["getGlobalSettings"]>;

function readSettings(cwd: string, agentDir: string, projectTrusted: boolean) {
	const settings = SettingsManager.create(cwd, agentDir, { projectTrusted });

	return { global: settings.getGlobalSettings(), project: settings.getProjectSettings() };
}

function settingsFromMemory(global: Settings, project: Settings, projectTrusted: boolean) {
	const contents = { global: JSON.stringify(global), project: JSON.stringify(project) };

	const storage: SettingsStorage = {
		withLock(scope, fn) {
			fn(contents[scope]);
		},
	};

	return SettingsManager.fromStorage(storage, { projectTrusted });
}

function assertFilesystemSources(sources: string[]) {
	const remote = sources.filter(isRemotePackageSource);

	if (remote.length > 0) {
		throw new Error(`Skill planning must not resolve remote package sources: ${remote.join(", ")}`);
	}
}

function includesBetterSkills(resources: ResolvedResource[]) {
	return resources.some(
		(resource) =>
			resource.enabled && [resource.path, resource.metadata.source].some((value) => value.includes("pi-better-skills")),
	);
}

function loadSkillsInOrder(cwd: string, agentDir: string, resources: ResolvedResource[]) {
	const byName = new Map<string, Skill>();

	for (const resource of resources) {
		const loaded = loadSkills({ cwd, agentDir, skillPaths: [resource.path], includeDefaults: false }).skills;

		for (const skill of loaded) {
			if (byName.has(skill.name)) continue;
			byName.set(skill.name, { ...skill, sourceInfo: { ...skill.sourceInfo, scope: resource.metadata.scope } });
		}
	}

	return [...byName.values()];
}

function installedPackages(
	packages: PackageSource[] | undefined,
	installedPath: ReturnType<typeof createInstalledPackageLookup>,
	scope: "user" | "project",
) {
	const installed: PackageSource[] = (packages ?? []).flatMap((pkg) => {
		const { source, filter } = parsePackageEntry(pkg);
		const path = installedPath(source, scope);

		if (path === undefined) return [];

		return [filter === undefined ? path : { ...filter, source: path }];
	});

	assertFilesystemSources(installed.map((pkg) => parsePackageEntry(pkg).source));

	return installed;
}

// WARNING: planning runs in the parent before any child exists: read only installed files, read project settings only for a child that trusts the project, never install or run a command (no npmCommand).
export async function discoverPlanningSkills(options: PlanningSkillDiscovery) {
	const { cwd, extensionSpecs, project } = options;
	const agentDir = options.agentDir ?? getAgentConfigDir();
	const installedPath = createInstalledPackageLookup(cwd, agentDir);
	const settings = readSettings(cwd, agentDir, project === "trusted");

	const settingsManager = settingsFromMemory(
		{
			...settings.global,
			packages: installedPackages(settings.global.packages, installedPath, "user"),
			npmCommand: undefined,
		},
		project === "trusted"
			? {
					...settings.project,
					packages: installedPackages(settings.project.packages, installedPath, "project"),
					npmCommand: undefined,
				}
			: {},
		project !== "none",
	);

	const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
	const resolved = await packageManager.resolve(async () => "skip");
	const settingsSkills = resolved.skills.filter((resource) => resource.enabled);

	if (extensionSpecs === undefined) {
		return {
			skills: loadSkillsInOrder(cwd, agentDir, settingsSkills),
			betterSkillsActive: includesBetterSkills(resolved.extensions),
		};
	}

	const installedSpecs = extensionSpecs.flatMap((spec) => {
		if (isBuiltinSource(spec)) return [spec];
		const path = installedPath(spec, "temporary");

		return path === undefined ? [] : [path];
	});

	assertFilesystemSources(installedSpecs);

	const extensionResources =
		installedSpecs.length === 0
			? { skills: [], extensions: [] }
			: await packageManager.resolveExtensionSources(installedSpecs, { temporary: true });

	return {
		skills: loadSkillsInOrder(cwd, agentDir, [
			...settingsSkills,
			...extensionResources.skills.filter((resource) => resource.enabled),
		]),
		betterSkillsActive: includesBetterSkills(extensionResources.extensions),
	};
}
