import { assert, describe, it } from "../support/index.ts";
import {
	buildParentEnvSnapshot,
	envNameMatchesPattern,
	filterDeniedEnv,
	parseDenyEnvList,
	pickPaneIdentityEnv,
	resolveDenyEnvPatterns,
	stripVolatileShellEnv,
} from "../../src/launch/child-env.ts";

void describe("child env policy", () => {
	void describe("parseDenyEnvList", () => {
		void it("splits comma-separated names, trims, drops empties, and dedupes", () => {
			assert.deepEqual(parseDenyEnvList("AWS_KEY, OPENAI_API_KEY ,,AWS_KEY,"), ["AWS_KEY", "OPENAI_API_KEY"]);
		});

		void it("returns an empty list for undefined, empty, and whitespace-only specs", () => {
			assert.deepEqual(parseDenyEnvList(undefined), []);
			assert.deepEqual(parseDenyEnvList(""), []);
			assert.deepEqual(parseDenyEnvList("  "), []);
		});

		void it("keeps unusual-but-legal env names verbatim except newline, which separates", () => {
			assert.deepEqual(parseDenyEnvList("FOO-BAR"), ["FOO-BAR"]);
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
			const filtered = filterDeniedEnv({ KEEP_ME: "1", OPENCODE_API_KEY: "secret", AWS_SECRET: "secret" }, [
				"OPENCODE_API_KEY",
				"AWS_*",
			]);

			assert.deepEqual(filtered, { KEEP_ME: "1" });
		});

		void it("silently ignores patterns that match nothing", () => {
			const filtered = filterDeniedEnv({ KEEP_ME: "1" }, ["DOES_NOT_EXIST", "ALSO_*"]);
			assert.deepEqual(filtered, { KEEP_ME: "1" });
		});

		void it("does not mutate the input env", () => {
			const env = { A: "1", B: "2" };
			filterDeniedEnv(env, ["A"]);
			assert.deepEqual(env, { A: "1", B: "2" });
		});
	});

	void describe("buildParentEnvSnapshot", () => {
		void it("keeps the launcher's session-bash opt-out out of a child's environment", () => {
			const snapshot = buildParentEnvSnapshot({ PI_SUBAGENT_DISABLE_SESSION_BASH: "1", PATH: "/bin", PWD: "/old" });

			assert.deepEqual(snapshot, { PATH: "/bin" });
		});
	});

	void describe("stripVolatileShellEnv", () => {
		void it("removes shell-relative vars that are meaningless in a new pane shell", () => {
			const stripped = stripVolatileShellEnv({
				PWD: "/old",
				OLDPWD: "/older",
				SHLVL: "3",
				_: "/bin/cat",
				PATH: "/bin",
			});

			assert.deepEqual(stripped, { PATH: "/bin" });
		});
	});

	void describe("pickPaneIdentityEnv", () => {
		// Only the herdr-core terminal's variables and the terminal type are pane identity; other multiplexers' are not.
		void it("extracts only the herdr-core terminal context from the pane shell env", () => {
			const picked = pickPaneIdentityEnv({
				HC_TERMINAL_ID: "t7",
				TERM: "xterm-256color",
				COLORTERM: "truecolor",
				ZELLIJ_PANE_ID: "7",
				TMUX: "/tmp/tmux-1000/default,123,0",
				TMUX_PANE: "%3",
				HERDR_ENV: "1",
				HERDR_PANE_ID: "w1:p1",
				WEZTERM_PANE: "5",
				CMUX_SOCKET_PATH: "/run/cmux.sock",
				OPENCODE_API_KEY: "secret",
				PATH: "/usr/bin",
			});

			assert.deepEqual(picked, {
				HC_TERMINAL_ID: "t7",
				TERM: "xterm-256color",
				COLORTERM: "truecolor",
			});
		});

		void it("skips unset and empty values", () => {
			assert.deepEqual(pickPaneIdentityEnv({ HC_TERMINAL_ID: undefined, TERM: "" }), {});
		});
	});
});
