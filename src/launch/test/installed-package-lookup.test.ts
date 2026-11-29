import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import * as fc from "fast-check";
import { assert, createTestDir, describe, it } from "../../../test/support/index.ts";
import {
	createInstalledPackageLookup,
	isBuiltinSource,
	isRemotePackageSource,
	type PackageScope,
} from "../installed-packages.ts";

interface Place {
	root: string;
	cwd: string;
	agentDir: string;
}

interface SourceCase {
	source: (place: Place) => string;
	installedAt: (place: Place, scope: PackageScope) => string;
}

const NO_PLACE: Place = { root: "/", cwd: "/", agentDir: "/" };

const SCOPES: readonly PackageScope[] = ["user", "project", "temporary"];

const segment = fc.stringMatching(/^[a-z][a-z0-9_-]{0,6}$/);

const hostName = fc.oneof(
	fc.constantFrom("github.com", "gitlab.com"),
	fc.stringMatching(/^[a-z][a-z0-9]{0,6}\.(com|org|dev)$/),
);

function sha8(text: string) {
	return createHash("sha256").update(text).digest("hex").slice(0, 8);
}

function scopeBaseDir({ cwd, agentDir }: Place, scope: PackageScope) {
	if (scope === "user") return agentDir;

	return scope === "project" ? join(cwd, ".pi") : cwd;
}

const npmSource: fc.Arbitrary<SourceCase> = fc
	.record({
		scopeName: fc.option(segment, { nil: undefined }),
		name: segment,
		version: fc.option(fc.constantFrom("1.2.3", "^1.0.0", "~2.1.0", ">=1.0.0", "latest", "next"), { nil: undefined }),
		trailing: fc.constantFrom("", " "),
	})
	.map(({ scopeName, name, version, trailing }) => {
		const packageName = scopeName === undefined ? name : `@${scopeName}/${name}`;
		const source = `npm:${packageName}${version === undefined ? "" : `@${version}`}${trailing}`;

		return {
			source: () => source,
			installedAt: ({ cwd, agentDir }, scope) => {
				if (scope === "user") return join(agentDir, "npm", "node_modules", packageName);

				if (scope === "project") return join(cwd, ".pi", "npm", "node_modules", packageName);

				return join(agentDir, "tmp", "extensions", "npm", sha8("npm-"), "node_modules", packageName);
			},
		} satisfies SourceCase;
	});

const gitSource: fc.Arbitrary<SourceCase> = fc
	.record({
		host: hostName,
		owner: segment,
		repo: segment,
		dotGit: fc.boolean(),
		ref: fc.option(fc.stringMatching(/^[a-z0-9][a-z0-9.-]{0,6}$/), { nil: undefined }),
		form: fc.constantFrom(
			(host: string, path: string) => `git:${host}/${path}`,
			(host: string, path: string) => `git:https://${host}/${path}`,
			(host: string, path: string) => `git:git@${host}:${path}`,
			(host: string, path: string) => `https://${host}/${path}`,
			(host: string, path: string) => `http://${host}/${path}`,
			(host: string, path: string) => `ssh://git@${host}/${path}`,
		),
	})
	.map(({ host, owner, repo, dotGit, ref, form }) => {
		const path = `${owner}/${repo}`;
		const source = `${form(host, `${path}${dotGit ? ".git" : ""}`)}${ref === undefined ? "" : `@${ref}`}`;

		return {
			source: () => source,
			installedAt: ({ cwd, agentDir }, scope) => {
				if (scope === "user") return join(agentDir, "git", host, path);

				if (scope === "project") return join(cwd, ".pi", "git", host, path);

				const prefix = `git-${host}`;

				return join(
					agentDir,
					"tmp",
					"extensions",
					prefix,
					sha8(`${prefix}-${path}${ref === undefined ? "" : `@${ref}`}`),
					path,
				);
			},
		} satisfies SourceCase;
	});

const relativeLocalSource: fc.Arbitrary<SourceCase> = fc
	.record({ dotSlash: fc.boolean(), parts: fc.array(segment, { minLength: 1, maxLength: 3 }) })
	.map(({ dotSlash, parts }) => {
		const source = `${dotSlash ? "./" : ""}${parts.join("/")}`;

		return {
			source: () => source,
			installedAt: (place, scope) => resolve(scopeBaseDir(place, scope), source),
		} satisfies SourceCase;
	});

// WARNING: a remote-looking prefix that is no Git URL (Pi's parseGitUrl needs git: or a protocol URL) is a local path to Pi.
const opaqueRemoteSource: fc.Arbitrary<SourceCase> = fc
	.record({ prefix: fc.constantFrom("github:", "http:", "ssh:"), rest: segment })
	.map(
		({ prefix, rest }) =>
			({
				source: () => `${prefix}${rest}`,
				installedAt: (place, scope) => resolve(scopeBaseDir(place, scope), `${prefix}${rest}`),
			}) satisfies SourceCase,
	);

const absoluteLocalSource: fc.Arbitrary<SourceCase> = fc
	.record({ parts: fc.array(segment, { minLength: 1, maxLength: 3 }), url: fc.boolean() })
	.map(({ parts, url }) => {
		const path = ({ root }: Place) => join(root, "absolute", ...parts);

		return {
			source: (place) => (url ? pathToFileURL(path(place)).href : path(place)),
			installedAt: path,
		} satisfies SourceCase;
	});

function piInstalledPath(cwd: string, agentDir: string, source: string, scope: PackageScope) {
	const manager = new DefaultPackageManager({
		cwd,
		agentDir,
		settingsManager: SettingsManager.inMemory({}, { projectTrusted: true }),
	});

	// WARNING: SAFETY: Pi types getInstalledPath for "user" | "project", but its body also takes "temporary" (dist/core/package-manager.js getInstalledPath, getGitInstallPath).
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY above; the oracle must reach Pi's temporary layout.
	const lookup = manager.getInstalledPath.bind(manager) as (source: string, scope: PackageScope) => string | undefined;

	return lookup(source, scope);
}

void describe("installed package lookup (filesystem only, Pi's install layout)", () => {
	void it("finds exactly the install Pi would load, for every source kind and scope, and nothing before it exists", () => {
		const root = createTestDir();
		let run = 0;

		fc.assert(
			fc.property(
				fc.oneof(npmSource, gitSource, relativeLocalSource, opaqueRemoteSource, absoluteLocalSource),
				fc.constantFrom(...SCOPES),
				(sourceCase, scope) => {
					run += 1;
					const runRoot = join(root, String(run));
					const place = { root: runRoot, cwd: join(runRoot, "project"), agentDir: join(runRoot, "agent") };
					const source = sourceCase.source(place);
					const installedAt = sourceCase.installedAt(place, scope);
					const lookup = createInstalledPackageLookup(place.cwd, place.agentDir);

					assert.equal(lookup(source, scope), undefined, "nothing is installed yet");

					mkdirSync(installedAt, { recursive: true });

					assert.equal(lookup(source, scope), installedAt, "the lookup finds the install");
					assert.equal(
						piInstalledPath(place.cwd, place.agentDir, source, scope),
						installedAt,
						"Pi loads the same install",
					);
				},
			),
		);
	});

	void it("finds the cached checkout of a temporary Git extension, which Pi loads without installing", () => {
		const root = createTestDir();
		const agentDir = join(root, "agent");

		const checkout = join(
			agentDir,
			"tmp",
			"extensions",
			"git-github.com",
			sha8("git-github.com-owner/tools@v1"),
			"owner/tools",
		);

		mkdirSync(checkout, { recursive: true });

		assert.equal(
			createInstalledPackageLookup(join(root, "project"), agentDir)("git:github.com/owner/tools@v1", "temporary"),
			checkout,
		);
	});

	void it("classifies a source as remote exactly when Pi does not read it as a local path or a builtin", () => {
		const whitespace = fc.constantFrom("", " ", "\t");

		fc.assert(
			fc.property(
				fc.oneof(
					fc.record({
						kind: fc.constant("remote"),
						text: fc.oneof(npmSource, gitSource, opaqueRemoteSource).map((c) => c.source(NO_PLACE)),
					}),
					fc.record({ kind: fc.constant("builtin"), text: segment.map((name) => `builtin:${name}`) }),
					fc.record({ kind: fc.constant("local"), text: relativeLocalSource.map((c) => c.source(NO_PLACE)) }),
					fc.record({
						kind: fc.constant("local"),
						text: fc.string().filter((s) => !/^\s*(npm|git|github|http|https|ssh|builtin):/.test(s)),
					}),
				),
				whitespace,
				whitespace,
				({ kind, text }, before, after) => {
					const source = `${before}${text}${after}`;

					assert.equal(isRemotePackageSource(source), kind === "remote", source);
					assert.equal(isBuiltinSource(source), kind === "builtin", source);
				},
			),
		);
	});
});
