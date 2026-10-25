import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestDir, assert, describe, it } from "../support/index.ts";

const run = promisify(execFile);

const REPO_ROOT = new URL("../..", import.meta.url);

const CALLER_PING_PLAIN_PARAMS = {
	type: "object",
	properties: { message: { type: "string", description: "What you need help with" } },
	required: ["message"],
	additionalProperties: false,
};

const SUBAGENT_DONE_PLAIN_PARAMS = {
	type: "object",
	properties: {},
	additionalProperties: false,
};

/**
 * Blocks every first-party resolution of `typebox` in a child process through
 * the real native module loaders (CJS require and ESM import) — no Pi import
 * aliases involved. Resolutions whose importing module is outside this
 * package's own source (SDK dependencies such as pi-ai, which ships its own
 * typebox dependency) still resolve, so the probe exercises exactly the
 * documented boundary: this package's own graph must not require typebox
 * before the optional loader falls back. The failure shape matches what Node
 * itself throws, so the optional loader must classify it as a missing package.
 */
const BLOCK_TYPEBOX_PRELOAD = `
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
const root = process.env.TYPEBOX_BLOCK_ROOT.replace(/\\/+$/, "");
function parentIsFirstParty(parentURL) {
	if (!root || !parentURL || !parentURL.startsWith("file:")) return false;
	const parentPath = fileURLToPath(parentURL);
	return parentPath.startsWith(root + "/") && !parentPath.startsWith(root + "/node_modules/");
}
registerHooks({
	resolve(specifier, context, next) {
		if ((specifier === "typebox" || specifier.startsWith("typebox/")) && parentIsFirstParty(context.parentURL)) {
			const failure = new Error("Cannot find package '" + specifier + "'");
			failure.code = "MODULE_NOT_FOUND";
			throw failure;
		}
		return next(specifier, context);
	},
});
`;

// Official compiled Pi uses Bun ResolveMessage objects, not Error instances, for this failure.
const BUN_BLOCK_TYPEBOX_PRELOAD = BLOCK_TYPEBOX_PRELOAD.replace(
	"throw failure;",
	'throw { name: "ResolveMessage", code: failure.code, message: failure.message };',
);

/**
 * Like the block above, but the failure is a corrupted package, not a missing
 * one: the optional loader must propagate it instead of degrading to the
 * plain-schema fallback.
 */
const CORRUPT_TYPEBOX_PRELOAD = `
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
const root = process.env.TYPEBOX_BLOCK_ROOT.replace(/\\/+$/, "");
function parentIsFirstParty(parentURL) {
	if (!root || !parentURL || !parentURL.startsWith("file:")) return false;
	const parentPath = fileURLToPath(parentURL);
	return parentPath.startsWith(root + "/") && !parentPath.startsWith(root + "/node_modules/");
}
registerHooks({
	resolve(specifier, context, next) {
		if ((specifier === "typebox" || specifier.startsWith("typebox/")) && parentIsFirstParty(context.parentURL)) {
			throw new Error("corrupted typebox payload: cannot read exports");
		}
		return next(specifier, context);
	},
});
`;

/**
 * Blocks only the `typebox/value` entry while the package root resolves: the
 * loader must treat a partially broken installed package as a genuine load
 * error, not as absence.
 */
const BLOCK_TYPEBOX_VALUE_PRELOAD = `
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
const root = process.env.TYPEBOX_BLOCK_ROOT.replace(/\\/+$/, "");
function parentIsFirstParty(parentURL) {
	if (!root || !parentURL || !parentURL.startsWith("file:")) return false;
	const parentPath = fileURLToPath(parentURL);
	return parentPath.startsWith(root + "/") && !parentPath.startsWith(root + "/node_modules/");
}
registerHooks({
	resolve(specifier, context, next) {
		if (specifier === "typebox/value" && parentIsFirstParty(context.parentURL)) {
			const failure = new Error("Cannot find package 'typebox/value'");
			failure.code = "MODULE_NOT_FOUND";
			throw failure;
		}
		return next(specifier, context);
	},
});
`;

/**
 * Registers one of the child-side tools against a recording ExtensionAPI and
 * prints the registered definitions as JSON, so the parent test can assert on
 * the parameters the absent-Typebox fallback produced. The sidecar mode drives
 * the real exit-sidecar supersession path, and the value-entry mode calls the
 * optional loader directly, both under this file's resolution blocks. The
 * host-typebox mode provides typebox the way the main extension factory does.
 */
const REGISTRATION_PROBE = `
const mode = process.argv[2];
const srcUrl = new URL("src/tools/", process.argv[3]);
const srcRootUrl = new URL("src/", process.argv[3]);
const registered = [];
const pi = {
	on() {},
	registerTool: (definition) => registered.push(definition),
	registerCommand() {},
};

if (mode === "host-typebox") {
	// Resolved from the dependency tree, outside this package's own sources, so
	// the block above still applies to every first-party resolution.
	const { createRequire } = await import("node:module");
	const hostRequire = createRequire(new URL("node_modules/", process.argv[3]));
	const { provideHostTypebox } = await import(new URL("optional-dependency.ts", srcUrl));
	provideHostTypebox({ Type: hostRequire("typebox").Type, Value: hostRequire("typebox/value") });
}

if (mode === "caller-ping" || mode === "host-typebox") {
	const { createCallerPingState, registerCallerPingTool } = await import(new URL("caller-ping.ts", srcUrl));
	registerCallerPingTool(pi, createCallerPingState(), {
		writeExitSignal: () => "accepted",
		requestShutdown: () => {},
		getOutputTokens: () => 0,
	});
} else if (mode === "exit-sidecar-supersede") {
	const { mkdtempSync, readFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { writeSubagentExitSidecar } = await import(new URL("session/exit-sidecar.ts", srcRootUrl));
	const sessionFile = join(mkdtempSync(join(tmpdir(), "typebox-sidecar-")), "child.session.jsonl");

	// A real error verdict whose diagnostic payload carries its own
	// "constructor" field — valid JSON that a data-property read would shadow.
	writeSubagentExitSidecar(sessionFile, {
		type: "error",
		errorMessage: "transient provider failure",
		constructor: "diagnostic metadata",
		outputTokens: 1,
	});
	const replaced = writeSubagentExitSidecar(sessionFile, { type: "done", outputTokens: 2 }, { supersede: true });
	process.stdout.write(JSON.stringify({ replaced, finalOutcome: JSON.parse(readFileSync(sessionFile + ".exit", "utf8")) }));
} else if (mode === "finite-json") {
	const { loadOptionalTypebox } = await import(new URL("optional-dependency.ts", srcUrl));
	const { parseJson, readJsonNumber, readPositiveJsonNumber } = await import(new URL("session/session-json.ts", srcRootUrl));
	const values = [parseJson("1e999"), parseJson("-1e999"), NaN, "5", null, true, 0, -1, 5];
	process.stdout.write(JSON.stringify({
		typeboxAvailable: loadOptionalTypebox() !== null,
		numberRejected: values.map((value) => readJsonNumber(value) === undefined),
		positiveRejected: values.map((value) => readPositiveJsonNumber(value) === undefined),
	}));
} else if (mode === "loader-failure") {
	const { loadOptionalTypebox } = await import(new URL("optional-dependency.ts", srcUrl));
	try {
		loadOptionalTypebox();
		process.stdout.write(JSON.stringify({ result: "returned" }));
	} catch (error) {
		process.stdout.write(JSON.stringify({ result: "thrown", error }));
	}
} else if (mode === "value-entry-missing") {
	const { loadOptionalTypebox } = await import(new URL("optional-dependency.ts", srcUrl));
	let outcome;
	try {
		const loaded = loadOptionalTypebox();
		outcome = { threw: null, loaderReturnedNull: loaded === null };
	} catch (error) {
		outcome = { threw: String(error && error.message), loaderReturnedNull: false };
	}
	process.stdout.write(JSON.stringify(outcome));
} else {
	const registerSubagentDone = (await import(new URL("subagent-done.ts", srcUrl))).default;
	registerSubagentDone(pi);
}

if (mode === "caller-ping" || mode === "subagent-done" || mode === "host-typebox") {
	process.stdout.write(JSON.stringify(registered.map((definition) => ({ name: definition.name, parameters: definition.parameters }))));
}
`;

interface ProbeOptions {
	preload: string;
	mode:
		| "caller-ping"
		| "host-typebox"
		| "subagent-done"
		| "exit-sidecar-supersede"
		| "value-entry-missing"
		| "loader-failure"
		| "finite-json";
}

async function runRegistrationProbe({ preload, mode }: ProbeOptions) {
	const dir = createTestDir();
	const preloadPath = join(dir, "preload.mjs");
	const probePath = join(dir, "registration-probe.mjs");
	writeFileSync(preloadPath, preload);
	writeFileSync(probePath, REGISTRATION_PROBE);

	// Child-side registration gating is the background-child shape: no surface,
	// auto-exit off, no denied tools, no set_tab_title opt-in. TYPEBOX_BLOCK_ROOT
	// scopes the resolution block to this package's own imports.
	const childEnv: NodeJS.ProcessEnv = { ...process.env, TYPEBOX_BLOCK_ROOT: REPO_ROOT.pathname };
	delete childEnv.PI_SUBAGENT_AUTO_EXIT;
	delete childEnv.PI_SUBAGENT_SURFACE;
	delete childEnv.PI_SUBAGENT_SESSION;
	delete childEnv.PI_DENY_TOOLS;
	delete childEnv.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;

	return run(process.execPath, ["--import", preloadPath, probePath, mode, REPO_ROOT.href], {
		env: childEnv,
		cwd: dir,
	});
}

function registeredTools(stdout: string): Array<{ name: string; parameters: unknown }> {
	return JSON.parse(stdout);
}

void describe("absent-typebox tool registration", () => {
	void it("registers caller_ping with the plain JSON schema when typebox cannot be resolved", async () => {
		const { stdout } = await runRegistrationProbe({ preload: BLOCK_TYPEBOX_PRELOAD, mode: "caller-ping" });
		assert.deepEqual(registeredTools(stdout), [{ name: "caller_ping", parameters: CALLER_PING_PLAIN_PARAMS }]);
	});

	void it("registers the child tools with plain JSON schemas when typebox cannot be resolved", async () => {
		const { stdout } = await runRegistrationProbe({ preload: BLOCK_TYPEBOX_PRELOAD, mode: "subagent-done" });
		const tools = registeredTools(stdout);
		const done = tools.find((tool) => tool.name === "subagent_done");
		const ping = tools.find((tool) => tool.name === "caller_ping");
		assert.ok(done, "subagent_done must register without typebox");
		assert.ok(ping, "caller_ping must register without typebox");
		assert.deepEqual(done.parameters, SUBAGENT_DONE_PLAIN_PARAMS);
		assert.deepEqual(ping.parameters, CALLER_PING_PLAIN_PARAMS);
	});

	void it("registers the child tools when Bun throws a non-Error missing-package failure", async () => {
		const { stdout } = await runRegistrationProbe({ preload: BUN_BLOCK_TYPEBOX_PRELOAD, mode: "subagent-done" });
		const tools = registeredTools(stdout);
		assert.deepEqual(tools.find((tool) => tool.name === "subagent_done")?.parameters, SUBAGENT_DONE_PLAIN_PARAMS);
		assert.deepEqual(tools.find((tool) => tool.name === "caller_ping")?.parameters, CALLER_PING_PLAIN_PARAMS);
	});

	void it("preserves primitive and malformed failures from loading a broken package", async () => {
		for (const error of [
			null,
			"Cannot find package 'typebox'",
			1,
			{},
			{ message: 1 },
			{ message: "Cannot find package 'typebox'", code: 1 },
		]) {
			const preload = BLOCK_TYPEBOX_PRELOAD.replace("throw failure;", `throw ${JSON.stringify(error)};`);
			// oxlint-disable-next-line no-await-in-loop -- each native-loader probe owns its process and failure
			const { stdout } = await runRegistrationProbe({ preload, mode: "loader-failure" });
			assert.deepEqual(JSON.parse(stdout), { result: "thrown", error });
		}
	});

	void it("uses the host-provided typebox when the package's own resolution fails", async () => {
		const { stdout } = await runRegistrationProbe({ preload: BLOCK_TYPEBOX_PRELOAD, mode: "host-typebox" });

		// A typebox object schema, unlike the plain fallback, omits additionalProperties.
		assert.deepEqual(registeredTools(stdout), [
			{
				name: "caller_ping",
				parameters: {
					type: "object",
					properties: { message: { type: "string", description: "What you need help with" } },
					required: ["message"],
				},
			},
		]);
	});

	void it("fails registration loudly when typebox resolves but is broken", async () => {
		const failure = await runRegistrationProbe({ preload: CORRUPT_TYPEBOX_PRELOAD, mode: "caller-ping" }).then(
			() => null,
			(error: { stderr?: string }) => error,
		);

		assert.ok(failure, "a broken typebox package must fail registration instead of falling back");
		assert.match(failure.stderr ?? "", /corrupted typebox payload/);
	});

	void it("supersedes a constructor-bearing error sidecar through the real writer without typebox", async () => {
		const { stdout } = await runRegistrationProbe({ preload: BLOCK_TYPEBOX_PRELOAD, mode: "exit-sidecar-supersede" });

		// The probe's output shape is fully deterministic, so the assertion is exact.
		assert.equal(
			stdout.trim(),
			JSON.stringify({
				replaced: true,
				finalOutcome: { type: "done", outputTokens: 2 },
			}),
		);
	});

	void it("fails loudly when the package root resolves but the value entry is missing", async () => {
		const { stdout } = await runRegistrationProbe({
			preload: BLOCK_TYPEBOX_VALUE_PRELOAD,
			mode: "value-entry-missing",
		});

		// The loader must treat a missing value entry on a resolved root as a
		// broken install, not as absence.
		assert.equal(
			stdout.trim(),
			JSON.stringify({ threw: "Cannot find package 'typebox/value'", loaderReturnedNull: false }),
		);
	});

	for (const typeboxAvailable of [true, false]) {
		void it(`rejects overflowing JSON numbers without coercion with typebox available=${typeboxAvailable}`, async () => {
			const { stdout } = await runRegistrationProbe({
				preload: typeboxAvailable ? "" : BLOCK_TYPEBOX_PRELOAD,
				mode: "finite-json",
			});

			assert.equal(
				stdout.trim(),
				JSON.stringify({
					typeboxAvailable,
					numberRejected: [true, true, true, true, true, true, false, false, false],
					positiveRejected: [true, true, true, true, true, true, true, true, false],
				}),
			);
		});
	}
});
