import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { getEffectiveAgentDefinitions } from "../definitions.ts";
import { trustedAgentProjectCwd } from "../project-agent-trust.ts";
import { assert, createTestDir, describe, it } from "../../../test/support/index.ts";

function project(options: { piResource?: boolean } = {}) {
	const dir = createTestDir();
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent-config");
	mkdirSync(join(process.env.PI_CODING_AGENT_DIR, "agents"), { recursive: true });
	mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
	writeFileSync(
		join(dir, ".pi", "agents", "scout.md"),
		"---\nname: scout\ndescription: Project scout\n---\nmarker: project",
	);

	if (options.piResource) writeFileSync(join(dir, ".pi", "settings.json"), "{}");

	return dir;
}

function saveTrust(path: string, decision: boolean) {
	new ProjectTrustStore(getAgentDir()).set(path, decision);
}

const runtimeTrusted = (cwd: string) => ({ cwd, isProjectTrusted: () => true });

function catalogNames(
	cwd: string,
	trustSource: Parameters<typeof trustedAgentProjectCwd>[0],
	cliArgs: readonly string[] = [],
) {
	const originalArgv = process.argv;
	process.argv = ["node", "pi", ...cliArgs];

	try {
		return getEffectiveAgentDefinitions(cwd, { trustedProjectCwd: trustedAgentProjectCwd(trustSource) }).map(
			(agent) => agent.name,
		);
	} finally {
		process.argv = originalArgv;
	}
}

void describe("project .pi/agents load only on Pi's runtime trust plus --approve or a saved trust decision (fail closed)", () => {
	void it("ignores project agents when the parent reports no trust, even with a saved trust and --approve", () => {
		const dir = project({ piResource: true });
		saveTrust(dir, true);

		assert.deepEqual(catalogNames(dir, { cwd: dir, isProjectTrusted: () => false }, ["--approve"]), []);
	});

	void it("ignores project agents when the context cannot report trust or throws", () => {
		const dir = project({ piResource: true });
		saveTrust(dir, true);

		assert.deepEqual(catalogNames(dir, { cwd: dir }), []);
		assert.deepEqual(
			catalogNames(dir, {
				cwd: dir,
				isProjectTrusted: () => {
					throw new Error("stale context");
				},
			}),
			[],
		);
	});

	void it("ignores project agents under Pi's vacuous trust of a project with no trust-gated resources", () => {
		const dir = project();

		assert.deepEqual(catalogNames(dir, runtimeTrusted(dir)), []);
	});

	void it("keeps ignoring project agents when trust-gated resources appear after Pi's vacuous trust", () => {
		const dir = project();

		assert.deepEqual(catalogNames(dir, runtimeTrusted(dir)), []);
		writeFileSync(join(dir, ".pi", "settings.json"), "{}");

		assert.deepEqual(catalogNames(dir, runtimeTrusted(dir)), []);
	});

	void it("ignores project agents under runtime trust with gated resources but no saved decision (session-only approval leaves no evidence)", () => {
		const dir = project({ piResource: true });

		assert.deepEqual(catalogNames(dir, runtimeTrusted(dir)), []);
	});

	void it("loads project agents of a project the user trusted in Pi's trust store", () => {
		const dir = project();
		saveTrust(dir, true);

		assert.deepEqual(catalogNames(dir, runtimeTrusted(dir)), ["scout"]);
	});

	void it("loads project agents under a saved trust of a parent folder, as Pi applies the nearest entry", () => {
		const dir = project();
		saveTrust(dirname(dir), true);

		assert.deepEqual(catalogNames(dir, runtimeTrusted(dir)), ["scout"]);
	});

	void it("ignores project agents when the nearest saved decision distrusts the project", () => {
		const dir = project({ piResource: true });
		saveTrust(dirname(dir), true);
		saveTrust(dir, false);

		assert.deepEqual(catalogNames(dir, runtimeTrusted(dir)), []);
	});

	void it("ignores project agents when the trust store is unreadable", () => {
		const dir = project({ piResource: true });
		writeFileSync(join(getAgentDir(), "trust.json"), "{not json");

		assert.deepEqual(catalogNames(dir, runtimeTrusted(dir)), []);
	});

	void it("loads project agents when Pi was started with --approve or -a", () => {
		const dir = project({ piResource: true });

		assert.deepEqual(catalogNames(dir, runtimeTrusted(dir), ["--approve"]), ["scout"]);
		assert.deepEqual(catalogNames(dir, runtimeTrusted(dir), ["--model", "m", "-a", "do it"]), ["scout"]);
	});

	void it("lets --no-approve override a saved trust, and the last approval flag win, as Pi does", () => {
		const dir = project({ piResource: true });
		saveTrust(dir, true);

		assert.deepEqual(catalogNames(dir, runtimeTrusted(dir), ["--no-approve"]), []);
		assert.deepEqual(catalogNames(dir, runtimeTrusted(dir), ["--approve", "--no-approve"]), []);
	});

	void it("does not read --approve inside prompt text, as a flag value, or after --", () => {
		const dir = project();

		for (const cliArgs of [
			["please run with --approve"],
			["--append-system-prompt", "--approve"],
			["--system-prompt", "--approve"],
			["--name", "--approve"],
			["--model", "--approve"],
			["--session", "--approve"],
			["--agent-dir", "--approve"],
			["--", "--approve"],
			["-p", "--", "--approve"],
		]) {
			assert.deepEqual(catalogNames(dir, runtimeTrusted(dir), cliArgs), [], JSON.stringify(cliArgs));
		}
	});

	void it("does not extend the parent's trust to another directory's .pi/agents", () => {
		const parent = project({ piResource: true });
		const other = project({ piResource: true });
		saveTrust(parent, true);

		assert.deepEqual(catalogNames(other, runtimeTrusted(parent), ["--approve"]), []);
	});
});
