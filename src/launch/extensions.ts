import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type PackageSource, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentDefaults } from "../agents/definitions.ts";
import {
	createInstalledPackageLookup,
	isRemotePackageSource,
	type PackageScope,
	parseNpmSource,
	parsePackageEntry,
} from "./installed-packages.ts";
import { expandHomeDir } from "../agents/config-dir.ts";

const SOURCE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export const SUBAGENTS_EXTENSION_PATH = join(SOURCE_ROOT, "index.ts");

export const CHILD_EXTENSION_PATH = join(SOURCE_ROOT, "child", "subagent-done.ts");

function isSchemeLikePath(value: string) {
	return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) && !/^[a-zA-Z]:[\\/]/.test(value);
}

function resolveSubagentExtensionSource(source: string, baseDir: string) {
	return isSchemeLikePath(source) ? source : resolve(baseDir, expandHomeDir(source));
}

export function resolveSubagentExtensions(agentDefs: AgentDefaults | null) {
	if (!agentDefs?.extensions) return undefined;
	const raw = agentDefs.extensions.trim().toLowerCase();

	if (raw === "all") return undefined;

	if (raw === "none") return [];

	if (raw === "false" || raw === "off" || raw === "[]") {
		throw new Error(
			`Invalid extensions value "${agentDefs.extensions}". Use "all", "none", or a comma-separated extension allowlist.`,
		);
	}

	const baseDir = agentDefs.cwdBase ?? process.cwd();

	const resolved = agentDefs.extensions
		.split(",")
		.map((source) => source.trim())
		.filter(Boolean)
		.map((source) => resolveSubagentExtensionSource(source, baseDir));

	return [...new Set(resolved)];
}

export function resolveConfiguredExtensionSources(
	sources: string[] | undefined,
	options: {
		cwd: string;
		agentDir: string;
		projectTrusted: boolean;
	},
) {
	if (sources === undefined || sources.length === 0) return sources;

	const { cwd, agentDir, projectTrusted } = options;
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
	const installedPath = createInstalledPackageLookup(cwd, agentDir);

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
			if (npmSource) return !npmSource.version && parseNpmSource(entry.source)?.name === npmSource.name;

			return isRemotePackageSource(source) && entry.source === source;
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

function includesSubagentsExtension(extensionSpecs: string[]) {
	return extensionSpecs.some((spec) => {
		const source = spec.trim();

		if (!source.startsWith("npm:")) return /(^|[/@:])pi-subagents(\b|[/@])/.test(source);

		const target = source.slice(source.lastIndexOf("npm:") + "npm:".length).trim();

		return /^pi-subagents(?:@|$)/.test(target);
	});
}

// WARNING: load pi-subagents after the listed extensions, so a later one cannot drop the spawning tools.
export function getExtensionLaunchArgs(extensionSpecs: string[] | undefined, spawningAllowed: boolean) {
	const args: string[] = [];

	if (extensionSpecs !== undefined) args.push("--no-extensions");
	args.push("-e", CHILD_EXTENSION_PATH);

	for (const extension of extensionSpecs ?? []) args.push("-e", extension);

	if (spawningAllowed && extensionSpecs !== undefined && !includesSubagentsExtension(extensionSpecs)) {
		args.push("-e", SUBAGENTS_EXTENSION_PATH);
	}

	return args;
}
