import {
	assert,
	createTestDir,
	describe,
	existsSync,
	exitStatusVar,
	isFishShell,
	it,
	join,
	pollForExit,
	rmSync,
	shellEscape,
	writeFileSync,
} from "../support/index.ts";

void describe("mux.ts", async () => {
	void describe("shellEscape", async () => {
		void it("wraps in single quotes", async () => {
			assert.equal(shellEscape("hello"), "'hello'");
		});

		void it("escapes single quotes", async () => {
			assert.equal(shellEscape("it's"), "'it'\\''s'");
		});

		void it("handles empty string", async () => {
			assert.equal(shellEscape(""), "''");
		});

		void it("handles special characters", async () => {
			const input = 'echo "hello $world" && rm -rf /';
			const escaped = shellEscape(input);
			assert.ok(escaped.startsWith("'"));
			assert.ok(escaped.endsWith("'"));
			assert.ok(escaped.includes("$world"));
		});
	});

	void describe("environment helpers", async () => {
		void it("detects fish shell and the correct exit status variable", async () => {
			process.env.SHELL = "/usr/bin/fish";
			assert.equal(isFishShell(), true);
			assert.equal(exitStatusVar(), "$status");

			process.env.SHELL = "/bin/zsh";
			assert.equal(isFishShell(), false);
			assert.equal(exitStatusVar(), "$?");
		});
	});

	void describe("exit sidecar polling", async () => {
		void it("returns a done result from the session exit sidecar", async () => {
			const dir = createTestDir();
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(sessionFile, "");
			writeFileSync(`${sessionFile}.exit`, JSON.stringify({ type: "done" }));

			try {
				const result = await pollForExit("ignored", new AbortController().signal, {
					interval: 10,
					sessionFile,
				});

				assert.equal(result.reason, "done");
				assert.equal(result.exitCode, 0);
				assert.equal(existsSync(`${sessionFile}.exit`), false);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		void it("returns a ping result from the session exit sidecar", async () => {
			const dir = createTestDir();
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(sessionFile, "");
			writeFileSync(
				`${sessionFile}.exit`,
				JSON.stringify({
					type: "ping",
					name: "Ping Child",
					message: "Need input",
				}),
			);

			try {
				const result = await pollForExit("ignored", new AbortController().signal, {
					interval: 10,
					sessionFile,
				});

				assert.equal(result.reason, "ping");
				assert.equal(result.exitCode, 0);
				assert.deepEqual(result.ping, {
					name: "Ping Child",
					message: "Need input",
				});
				assert.equal(existsSync(`${sessionFile}.exit`), false);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});
});
