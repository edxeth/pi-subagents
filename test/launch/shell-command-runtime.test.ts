// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { shellEscape } from "../../src/mux.ts";
import { createTestDir, removeCreatedTestDir } from "../support/fixture-kit.ts";
import { assert, describe, it } from "../support/node.ts";

const BUILDER_PATH = fileURLToPath(new URL("../../src/launch/shell-command.ts", import.meta.url));

const PROCESS_TIMEOUT_MS = 30_000;

// Import the real builder at runtime so its import.meta.url still locates the packaged launcher.
// The fixture never interprets a script argument itself: a compiled app must enter Bun runtime mode.
const PARENT_SOURCE = `
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const [mode, ...args] = process.argv.slice(2);
if (mode === "prepare") {
  const [builderPath, outputFile] = args;
  const { buildInteractiveShellCommand } = await import(pathToFileURL(builderPath).href);
  const launch = buildInteractiveShellCommand({
    cwd: dirname(outputFile),
    piArgs: ["child", outputFile, "--session", "session with 'quotes'.jsonl"],
    envOverrides: { PI_SUBAGENT_NAME: "runtime-child", PI_DENY_TOOLS: "ask_user" },
    doneSentinelFile: join(dirname(outputFile), "done"),
    acknowledgeSpawn: true,
  });
  console.log(JSON.stringify({ command: launch.command, capsulePath: launch.capsulePath }));
} else if (mode === "child") {
  writeFileSync(args[0], JSON.stringify({
    args,
    name: process.env.PI_SUBAGENT_NAME,
    deniedTools: process.env.PI_DENY_TOOLS,
    bunBeBun: process.env.BUN_BE_BUN ?? null,
  }));
  process.exitCode = 23;
} else {
  console.error("Bundled entrypoint received the launcher path instead of child arguments");
  process.exitCode = 7;
}
`;

function fixtureEnv(root: string): NodeJS.ProcessEnv {
	return {
		PATH: process.env.PATH,
		HOME: root,
		TMPDIR: root,
		SHELL: "/bin/sh",
		PI_SUBAGENT_ENV_CAPSULE_DIR: root,
	};
}

function runProcess(command: string, args: string[], root: string, env: NodeJS.ProcessEnv): string {
	const result = spawnSync(command, args, {
		cwd: root,
		env,
		encoding: "utf8",
		timeout: PROCESS_TIMEOUT_MS,
	});

	assert.equal(result.error, undefined, `${command}: ${result.error?.message}`);
	assert.equal(result.status, 0, `${command}: ${result.stderr}`);

	return result.stdout;
}

function assertChildLaunch(root: string, command: string, entryArgs: string[]): void {
	const outputDir = join(root, `${basename(command)} child's working directory`);
	mkdirSync(outputDir);
	const outputFile = join(outputDir, "child.json");

	// Isolate the launcher contract from the separate virtual argv[1] resolver behavior.
	const env = {
		...fixtureEnv(root),
		PI_SUBAGENT_PI_COMMAND: [command, ...entryArgs].map(shellEscape).join(" "),
	};

	const prepared = runProcess(command, [...entryArgs, "prepare", BUILDER_PATH, outputFile], root, env);
	const launch = JSON.parse(prepared);
	runProcess("/bin/sh", ["-c", launch.command], root, fixtureEnv(root));

	assert.equal(existsSync(outputFile), true, "the pane command must execute the launcher and start the intended child");
	const child = JSON.parse(readFileSync(outputFile, "utf8"));
	assert.deepEqual(child.args, [outputFile, "--session", "session with 'quotes'.jsonl"]);
	assert.equal(child.name, "runtime-child");
	assert.equal(child.deniedTools, "ask_user");
	assert.equal(child.bunBeBun, null, "the launcher's Bun runtime mode must not reach the child");
	assert.equal(existsSync(launch.capsulePath), false, "the launcher consumes the capsule");
	assert.match(readFileSync(join(outputDir, "done.spawned"), "utf8"), /^\d+\n$/);
	assert.equal(readFileSync(join(outputDir, "done"), "utf8"), "__SUBAGENT_DONE_23__\n");
}

void describe("interactive shell command under real runtimes", () => {
	void it("starts intended children under Bun-compiled parents regardless of executable name", () => {
		const root = createTestDir();

		try {
			const entry = join(root, "parent.mjs");
			const binary = join(root, "pi-runtime");
			writeFileSync(entry, PARENT_SOURCE);
			runProcess(
				"bun",
				[
					"build",
					"--compile",
					"--compile-autoload-package-json",
					"--no-compile-autoload-dotenv",
					"--no-compile-autoload-bunfig",
					entry,
					"--outfile",
					binary,
				],
				root,
				fixtureEnv(root),
			);
			assertChildLaunch(root, binary, []);

			const namedNode = join(root, "node");
			renameSync(binary, namedNode);
			assertChildLaunch(root, namedNode, []);

			const namedBun = join(root, "bun");
			renameSync(namedNode, namedBun);
			assertChildLaunch(root, namedBun, []);
		} finally {
			removeCreatedTestDir(root);
		}
	});

	for (const runtime of [process.execPath, "bun"]) {
		void it(`preserves ordinary ${basename(runtime)} script launches`, () => {
			const root = createTestDir();

			try {
				const entry = join(root, "parent.mjs");
				writeFileSync(entry, PARENT_SOURCE);
				assertChildLaunch(root, runtime, [entry]);
			} finally {
				removeCreatedTestDir(root);
			}
		});
	}
});
