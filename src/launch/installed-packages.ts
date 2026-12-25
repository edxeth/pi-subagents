import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultPackageManager, type PackageSource, SettingsManager } from "@earendil-works/pi-coding-agent";
import { expandHomeDir } from "../agents/config-dir.ts";

export type PackageScope = "user" | "project" | "temporary";

const REMOTE_SOURCE_PREFIXES = ["npm:", "git:", "github:", "http:", "https:", "ssh:"];

export function isRemotePackageSource(source: string) {
	const trimmed = source.trim();

	return REMOTE_SOURCE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export function parsePackageEntry(pkg: PackageSource) {
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Pi's settings parse a package entry as a source string or a filter object; this is where the two are told apart.
	if (typeof pkg === "string") return { source: pkg, filter: undefined };

	return { source: pkg.source, filter: pkg };
}

export function isBuiltinSource(source: string) {
	return source.trim().startsWith("builtin:");
}

export function parseNpmSource(source: string) {
	const trimmed = source.trim();

	if (!trimmed.startsWith("npm:")) return undefined;
	const spec = trimmed.slice("npm:".length).trim();

	if (!spec) return undefined;
	const [, name = spec, version] = /^(@?[^@]+(?:\/[^@]+)?)(?:@(.+))?$/.exec(spec) ?? [];

	return { name, version };
}

function temporaryNpmRoot(agentDir: string) {
	const hash = createHash("sha256").update("npm-").digest("hex").slice(0, 8);

	return join(agentDir, "tmp", "extensions", "npm", hash);
}

function npmInstallRoot(cwd: string, agentDir: string, scope: PackageScope) {
	if (scope === "temporary") return temporaryNpmRoot(agentDir);

	return scope === "project" ? join(cwd, ".pi", "npm") : join(agentDir, "npm");
}

function resolveLocalPath(source: string, baseDir: string) {
	const trimmed = source.trim();

	if (trimmed.startsWith("file://")) return fileURLToPath(trimmed);

	return resolve(baseDir, expandHomeDir(trimmed));
}

function existing(path: string | undefined) {
	return path !== undefined && existsSync(path) ? path : undefined;
}

// WARNING: never pass an npm source to Pi's getInstalledPath: for a user package it runs `npm root -g` through the configured npmCommand.
export function createInstalledPackageLookup(cwd: string, agentDir: string) {
	const gitLookup = new DefaultPackageManager({
		cwd,
		agentDir,
		settingsManager: SettingsManager.inMemory({}, { projectTrusted: true }),
	});

	// WARNING: SAFETY: Pi types getInstalledPath for "user" | "project", but its body also takes "temporary": a Git source maps to its cached checkout (getGitInstallPath, getTemporaryDir) and is checked with existsSync; no command runs, and the only write is Pi's own 0700 temporary extension folder.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY above; Pi exposes no typed lookup of a temporary Git checkout.
	const installedInAnyScope = gitLookup.getInstalledPath.bind(gitLookup) as (
		source: string,
		scope: PackageScope,
	) => string | undefined;

	return (source: string, scope: PackageScope) => {
		if (isBuiltinSource(source)) return undefined;

		const npmSource = parseNpmSource(source);

		if (npmSource) {
			return existing(join(npmInstallRoot(cwd, agentDir, scope), "node_modules", npmSource.name));
		}

		if (isRemotePackageSource(source)) {
			return installedInAnyScope(source, scope);
		}

		const baseDir = scope === "user" ? agentDir : scope === "project" ? join(cwd, ".pi") : cwd;

		return existing(resolveLocalPath(source, baseDir));
	};
}
