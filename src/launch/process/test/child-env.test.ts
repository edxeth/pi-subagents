import { assert, describe, it } from "../../../../test/support/index.ts";
import {
	buildParentEnvSnapshot,
	envNameMatchesPattern,
	filterDeniedEnv,
	parseDenyEnvList,
	resolveDenyEnvPatterns,
} from "../child-env.ts";

void describe("child env policy", () => {
	void describe("parseDenyEnvList", () => {
		void it("splits comma-separated names, trims, drops empties, and dedupes", () => {
			assert.deepEqual(parseDenyEnvList("AWS_KEY, OPENAI_API_KEY ,,AWS_KEY,FOO-BAR,"), [
				"AWS_KEY",
				"OPENAI_API_KEY",
				"FOO-BAR",
			]);
		});

		void it("returns an empty list for undefined, empty, and whitespace-only specs", () => {
			assert.deepEqual(parseDenyEnvList(undefined), []);
			assert.deepEqual(parseDenyEnvList(""), []);
			assert.deepEqual(parseDenyEnvList("  "), []);
		});

		void it("accepts newline-separated YAML block entries", () => {
			assert.deepEqual(parseDenyEnvList("AWS_*\nOPENCODE_API_KEY\n"), ["AWS_*", "OPENCODE_API_KEY"]);
		});
	});

	void describe("resolveDenyEnvPatterns", () => {
		void it("unions agent frontmatter deny-env with the global PI_SUBAGENT_ENV_DENY", () => {
			const patterns = resolveDenyEnvPatterns("AWS_*, MY_KEY", { PI_SUBAGENT_ENV_DENY: "MY_KEY, GLOBAL_*" });
			assert.deepEqual(patterns, ["AWS_*", "MY_KEY", "GLOBAL_*"]);
		});

		void it("returns an empty list when neither source is set", () => {
			assert.deepEqual(resolveDenyEnvPatterns(undefined, {}), []);
		});
	});

	void describe("envNameMatchesPattern", () => {
		void it("matches exact names without wildcards", () => {
			assert.equal(envNameMatchesPattern("OPENCODE_API_KEY", "OPENCODE_API_KEY"), true);
			assert.equal(envNameMatchesPattern("OPENCODE_API_KEY_EXTRA", "OPENCODE_API_KEY"), false);
		});

		void it("treats * as any-sequence wildcard including empty", () => {
			assert.equal(envNameMatchesPattern("AWS_ACCESS_KEY_ID", "AWS_*"), true);
			assert.equal(envNameMatchesPattern("AWS_", "AWS_*"), true);
			assert.equal(envNameMatchesPattern("AWS", "AWS_*"), false);
			assert.equal(envNameMatchesPattern("OPENCODE_API_KEY", "AWS_*"), false);
			assert.equal(envNameMatchesPattern("AXB", "A*B"), true);
			assert.equal(envNameMatchesPattern("AB", "A*B"), true);
			assert.equal(envNameMatchesPattern("AXBC", "A*B"), false);
		});

		void it("matches everything with a lone star", () => {
			assert.equal(envNameMatchesPattern("ANYTHING", "*"), true);
		});

		void it("keeps matching literal for names with shell-hostile characters", () => {
			assert.equal(envNameMatchesPattern("SAFE\nprintf injected > /tmp/x#", "SAFE\nprintf injected > /tmp/x#"), true);
			assert.equal(envNameMatchesPattern("SAFE\nprintf injected > /tmp/x#", "SAFE*"), true);
		});
	});

	void describe("filterDeniedEnv", () => {
		void it("removes denied names and keeps everything else", () => {
			const env = { KEEP_ME: "1", OPENCODE_API_KEY: "secret", AWS_SECRET: "secret" };

			assert.deepEqual(filterDeniedEnv(env, ["OPENCODE_API_KEY", "AWS_*", "DOES_NOT_EXIST"]), { KEEP_ME: "1" });
			assert.equal(Object.keys(env).length, 3, "the caller's environment keeps its variables");
		});
	});

	void describe("buildParentEnvSnapshot", () => {
		void it("keeps the launcher's session-bash opt-out out of a child's environment", () => {
			const snapshot = buildParentEnvSnapshot({ PI_SUBAGENT_DISABLE_SESSION_BASH: "1", PATH: "/bin" });

			assert.deepEqual(snapshot, { PATH: "/bin" });
		});

		void it("leaves out the variables that describe the parent's own shell", () => {
			const snapshot = buildParentEnvSnapshot({
				PWD: "/old",
				OLDPWD: "/older",
				SHLVL: "3",
				_: "/bin/cat",
				PATH: "/bin",
			});

			assert.deepEqual(snapshot, { PATH: "/bin" });
		});
	});
});
