import { type PackageSource, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentDefaults } from "../agents/definitions.ts";
import type { ResumeMode } from "../session/session-files.ts";
import { parseCommandWords } from "./process/child-command.ts";
import { createInstalledPackageLookup, type PackageScope, parsePackageEntry } from "./installed-packages.ts";

interface NpmSource {
	name: string;
	version?: string;
}

function isGitSource(source: string) {
	return /^(?:git:|https?:\/\/|ssh:\/\/|git:\/\/)/.test(source);
}

function parseNpmSource(source: string) {
	if (!source.startsWith("npm:")) return undefined;
	const spec = source.slice("npm:".length).trim();

	if (!spec) return undefined;
	const versionSeparator = spec.lastIndexOf("@");

	if (versionSeparator > 0) {
		return {
			name: spec.slice(0, versionSeparator),
			version: spec.slice(versionSeparator + 1),
		} satisfies NpmSource;
	}

	return { name: spec } satisfies NpmSource;
}

function isProjectTrustedForLaunch(agentDefs: AgentDefaults | null, mode: ResumeMode) {
	let trusted = mode !== "background" && agentDefs?.trustProject === true;

	for (const flag of parseCommandWords(agentDefs?.flags ?? "")) {
		if (flag === "--approve") trusted = true;

		if (flag === "--no-approve") trusted = false;
	}

	return trusted;
}

export function resolveConfiguredExtensionSources(
	sources: string[] | undefined,
	options: {
		cwd: string;
		agentDir: string;
		agentDefs: AgentDefaults | null;
		mode: ResumeMode;
	},
) {
	if (sources === undefined || sources.length === 0) return sources;

	const projectTrusted = isProjectTrustedForLaunch(options.agentDefs, options.mode);

	const settingsManager = SettingsManager.create(options.cwd, options.agentDir, {
		projectTrusted,
	});

	const installedPath = createInstalledPackageLookup(options.cwd, options.agentDir);

	const configuredIn = (packages: PackageSource[] | undefined, scope: Exclude<PackageScope, "temporary">) =>
		(packages ?? []).map((pkg) => {
			const { source, filter } = parsePackageEntry(pkg);

			return { source, scope, filtered: filter !== undefined, installedPath: installedPath(source, scope) };
		});

	const configured = [
		...configuredIn(settingsManager.getGlobalSettings().packages, "user"),
		...(projectTrusted ? configuredIn(settingsManager.getProjectSettings().packages, "project") : []),
	];

	const resolved: string[] = [];

	for (const source of sources) {
		const npmSource = parseNpmSource(source);

		const matches = configured.filter((entry) => {
			if (npmSource && !npmSource.version) {
				return parseNpmSource(entry.source)?.name === npmSource.name;
			}

			return isGitSource(source) && entry.source === source;
		});

		const match = matches.find((entry) => entry.scope === "project") ?? matches[0];

		if (!match || match.filtered || !match.installedPath) {
			resolved.push(source);
			continue;
		}

		resolved.push(match.installedPath);
	}

	return [...new Set(resolved)];
}
