import {
	after,
	assert,
	before,
	beforeEach,
	createTestDir,
	describe,
	existsSync,
	homedir,
	it,
	join,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "./support/index.ts";
import {
	buildChildContextBoundaryForTest,
	buildChildContextBoundarySystemPromptForTest,
	getProjectName,
	getCacheRoot,
	getProjectCacheDir,
	getSessionCacheDir,
	resolveProjectRoot,
	resolveSessionCachePath,
} from "./support/project.ts";

void describe("cache paths", () => {
	let dir: string;

	before(() => {
		dir = createTestDir();
	});

	beforeEach(() => {
		delete process.env.PI_SUBAGENT_CACHE_DIR;
	});

	after(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	void it("uses PI_SUBAGENT_CACHE_DIR as the artifact storage root when set", () => {
		const explicitRoot = join(dir, "explicit-root");
		mkdirSync(explicitRoot, { recursive: true });
		process.env.PI_SUBAGENT_CACHE_DIR = explicitRoot;

		assert.equal(getCacheRoot(), explicitRoot);
	});

	void it("finds the nearest package root when no git root exists", () => {
		const pkgRoot = join(dir, "pkg-root");
		const nested = join(pkgRoot, "src", "feature");
		mkdirSync(nested, { recursive: true });
		writeFileSync(join(pkgRoot, "package.json"), "{}");

		assert.equal(resolveProjectRoot(nested), pkgRoot);
	});

	void it("prefers a git root over package.json roots", () => {
		const gitRoot = join(dir, "git-root");
		const pkgRoot = join(gitRoot, "packages", "feature");
		const nested = join(pkgRoot, "src");
		mkdirSync(join(gitRoot, ".git"), { recursive: true });
		mkdirSync(nested, { recursive: true });
		writeFileSync(join(pkgRoot, "package.json"), "{}");

		assert.equal(resolveProjectRoot(nested), gitRoot);
	});

	void it("falls back to the cwd when no markers exist", () => {
		const base = existsSync("/dev/shm") ? mkdtempSync(join("/dev/shm", "subagents-test-")) : join(dir, "plain-root");
		const plain = join(base, "plain", "folder");

		try {
			mkdirSync(plain, { recursive: true });

			assert.equal(resolveProjectRoot(plain), plain);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	void it("keeps its files in Pi's cache folder, under ~/.pi/agent when PI_CODING_AGENT_DIR is not set", () => {
		delete process.env.PI_CODING_AGENT_DIR;

		assert.equal(getCacheRoot(), join(homedir(), ".pi", "agent", "cache", "pi-subagents"));
	});

	void it("reads PI_CODING_AGENT_DIR as Pi does and hands children an absolute cache folder", () => {
		process.env.PI_CODING_AGENT_DIR = "~/agent-from-tilde";
		assert.equal(getCacheRoot(), join(homedir(), "agent-from-tilde", "cache", "pi-subagents"));

		process.env.PI_CODING_AGENT_DIR = "";
		assert.equal(getCacheRoot(), join(homedir(), ".pi", "agent", "cache", "pi-subagents"));

		process.env.PI_CODING_AGENT_DIR = "file:///tmp/agent-from-url";
		assert.equal(getCacheRoot(), join("/tmp", "agent-from-url", "cache", "pi-subagents"));

		process.env.PI_CODING_AGENT_DIR = join("relative", "agent");
		assert.equal(getCacheRoot(), join(process.cwd(), "relative", "agent", "cache", "pi-subagents"));
	});

	void it("builds project and session paths under the cache folder of PI_CODING_AGENT_DIR", () => {
		const agentDir = join(dir, "agent-dir");
		const projectRoot = join(dir, "cache-project");
		const nested = join(projectRoot, "src");
		mkdirSync(join(projectRoot, ".git"), { recursive: true });
		mkdirSync(nested, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = agentDir;
		const projectDir = join(agentDir, "cache", "pi-subagents", "projects", "cache-project");

		assert.equal(getProjectName(nested), "cache-project");
		assert.equal(getCacheRoot(), join(agentDir, "cache", "pi-subagents"));
		assert.equal(getProjectCacheDir(nested), projectDir);
		assert.equal(getSessionCacheDir(nested, "session-123"), join(projectDir, "sessions", "session-123"));
		assert.equal(
			resolveSessionCachePath(nested, "session-123", "prompts/notes.md"),
			join(projectDir, "sessions", "session-123", "prompts", "notes.md"),
		);
	});

	void it("keeps the repo-derived project name when PI_SUBAGENT_CACHE_DIR is set", () => {
		const projectRoot = join(dir, "real-project");
		const nested = join(projectRoot, "src");
		const explicitRoot = join(dir, "custom-cache-root");
		mkdirSync(join(projectRoot, ".git"), { recursive: true });
		mkdirSync(nested, { recursive: true });
		mkdirSync(explicitRoot, { recursive: true });
		process.env.PI_SUBAGENT_CACHE_DIR = explicitRoot;

		assert.equal(getProjectName(nested), "real-project");
		assert.equal(getProjectCacheDir(nested), join(explicitRoot, "projects", "real-project"));
	});

	void it("names the project after PI_SUBAGENT_REPOSITORY_ROOT when a worktree child inherits it", () => {
		const worktree = join(dir, "worktrees", "repo-0123", "0123456789ab");
		mkdirSync(join(worktree, "src"), { recursive: true });
		writeFileSync(join(worktree, ".git"), "gitdir: elsewhere\n");

		assert.equal(getProjectName(join(worktree, "src")), "0123456789ab", "without the variable: today's rule");
		process.env.PI_SUBAGENT_REPOSITORY_ROOT = join(dir, "top-level-repo");
		assert.equal(getProjectName(join(worktree, "src")), "top-level-repo");
		assert.equal(getProjectCacheDir(join(worktree, "src")), join(getCacheRoot(), "projects", "top-level-repo"));
	});
});

void describe("child context boundary", () => {
	void it("describes fork handoff placement and non-spawning behavior", () => {
		const boundary = buildChildContextBoundaryForTest({
			name: "greeter",
			spawningAllowed: false,
		});

		assert.match(boundary, /<subagent-boundary>/);
		assert.match(
			boundary,
			/Everything before this message was inherited from the parent Pi session as background context\./,
		);
		assert.match(
			boundary,
			/Do not treat messages before this boundary as your current role, task, or available tool set\./,
		);
		assert.match(boundary, /child subagent named "greeter"/);
		assert.match(boundary, /Subagent-launching tools are not available in this child session\./);
		assert.match(boundary, /Your active assignment is the next user message from the parent\./);
	});

	void it("describes spawning-enabled behavior without claiming tools always exist", () => {
		const boundary = buildChildContextBoundaryForTest({
			name: "coordinator",
			spawningAllowed: true,
			spawnableAgents: ["scout", "reviewer"],
			spawnBudget: 2,
			spawnWidth: 3,
		});

		assert.match(boundary, /Subagent-launching tools may be available in this child session\./);
		assert.match(
			boundary,
			/Use them only if they are actually available to you and your active assignment requires delegation\./,
		);
		assert.match(
			boundary,
			/You may launch only these agents: scout, reviewer\. Remaining nested launch budget: 2\. Max concurrent children: 3\./,
		);

		const unrestricted = buildChildContextBoundaryForTest({
			name: "root-coordinator",
			spawningAllowed: true,
			spawnableAgents: true,
			spawnBudget: 1,
			spawnWidth: 4,
		});

		assert.match(unrestricted, /You may launch any agent\./);

		const denied = buildChildContextBoundaryForTest({
			name: "worker",
			spawningAllowed: false,
			spawnableAgents: [],
			spawnBudget: null,
			spawnWidth: null,
		});

		assert.doesNotMatch(denied, /You may launch/);
	});

	void it("uses a small system prompt pointer to the boundary tag", () => {
		assert.equal(
			buildChildContextBoundarySystemPromptForTest(),
			"If this session contains a <subagent-boundary> message, treat it as the handoff point from inherited parent context to your active child-subagent task. Follow that boundary message when interpreting prior context and the next user task.",
		);
	});
});
