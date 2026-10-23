import { mkdirSync, realpathSync } from "node:fs";
import { describe, it } from "node:test";
import {
	CALLER_PING_TOOL_NAME,
	SET_TAB_TITLE_TOOL_NAME,
	SUBAGENT_DONE_TOOL_NAME,
	SUBAGENT_KILL_TOOL_NAME,
	SUBAGENT_RESUME_TOOL_NAME,
	SUBAGENT_TOOL_NAME,
} from "../../src/tools/tool-names.ts";
import { createWorktreeGuard, type GuardBlock, type WorktreeGuard } from "../../src/worktree/guard.ts";
import { listProtectedRoots, pathForms } from "../../src/worktree/paths.ts";
import { createCommittedRepository, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, createTestDir, join } from "../support/index.ts";

/**
 * Expected results come from plan decision 13 and AC 6
 * (.scratch/support-worktrees/plan.md) and the ticket brief for the matcher.
 */

const EXEMPT_TOOLS = [
	SUBAGENT_TOOL_NAME,
	SUBAGENT_RESUME_TOOL_NAME,
	SUBAGENT_KILL_TOOL_NAME,
	SET_TAB_TITLE_TOOL_NAME,
	CALLER_PING_TOOL_NAME,
	SUBAGENT_DONE_TOOL_NAME,
];

/** The parent checkout: a linked worktree whose main checkout is MAIN. */
const PARENT = "/home/me/repo";

/** The parent checkout's real path, as Git records it when /home/me is a link. */
const PARENT_REAL = "/data/me/repo";

const MAIN = "/home/me/main";

const WORKTREE_ROOT = "/home/me/.pi/agent/worktrees";

const OWN = `${WORKTREE_ROOT}/repo-0123456789ab/abcdef012345`;

const SIBLING = `${WORKTREE_ROOT}/repo-0123456789ab/fedcba987654`;

/** The own worktree's `~/` spelling, which listProtectedRoots also lists (home is /home/me). */
const OWN_HOME_FORM = "~/.pi/agent/worktrees/repo-0123456789ab/abcdef012345";

const OWN_FORMS = [OWN, OWN_HOME_FORM];

const PROTECTED_ROOTS = [MAIN, "~/main", PARENT, PARENT_REAL, "~/repo", OWN, SIBLING, WORKTREE_ROOT];

function literalGuard(): WorktreeGuard {
	return createWorktreeGuard({
		protectedRoots: PROTECTED_ROOTS,
		ownWorktree: OWN,
		ownWorktreeForms: OWN_FORMS,
		exemptTools: EXEMPT_TOOLS,
	});
}

function assertBlocked(block: GuardBlock | null, tool: string, path: string): GuardBlock {
	assert.ok(block, `expected ${tool} to be blocked for ${path}`);
	assert.equal(block.tool, tool);
	assert.equal(block.path, path);

	return block;
}

void describe("worktree guard: per-tool rules", () => {
	void it("allows a write inside the worktree whose content quotes a parent path", () => {
		const guard = literalGuard();

		assert.equal(
			guard.check("write", { path: `${OWN}/notes.md`, content: `copied from ${PARENT}/src/a.ts and ${MAIN}` }),
			null,
		);
	});

	void it("blocks a write and an edit whose path is in the parent checkout", () => {
		const guard = literalGuard();

		assertBlocked(guard.check("write", { path: `${PARENT}/src/a.ts`, content: "x" }), "write", `${PARENT}/src/a.ts`);
		// A codemode script's nested edit reaches the handler as its own edit call.
		assertBlocked(
			guard.check("edit", { path: `${PARENT}/src/a.ts`, edits: [{ oldText: "a", newText: "b" }] }),
			"edit",
			`${PARENT}/src/a.ts`,
		);
	});

	void it("does not block codemode by its script text", () => {
		const guard = literalGuard();
		const code = `await tools.edit({ path: "${PARENT}/src/a.ts", edits: [{ oldText: "a", newText: "b" }] });`;

		assert.equal(guard.check("codemode", { code }), null);
	});

	void it("checks only the path argument of the built-in file tools", () => {
		const guard = literalGuard();

		for (const tool of ["read", "ls", "grep", "find"]) {
			assertBlocked(guard.check(tool, { path: `${PARENT}/src` }), tool, `${PARENT}/src`);
		}

		assert.equal(guard.check("grep", { pattern: PARENT, path: `${OWN}/src` }), null, "grep pattern is not a path");
		assert.equal(guard.check("find", { pattern: `${MAIN}/**` }), null, "find pattern is not a path");
		assert.equal(guard.check("ls", {}), null, "ls without a path lists the cwd");
		assert.equal(
			guard.check("edit", { path: `${OWN}/a.ts`, edits: [{ oldText: PARENT, newText: MAIN }] }),
			null,
			"edit text is not a path",
		);
	});

	void it("blocks a bash command naming the main checkout of a linked parent", () => {
		const guard = literalGuard();

		assertBlocked(guard.check("bash", { command: `git -C ${MAIN} status` }), "bash", MAIN);
	});

	void it("allows a bash command naming only the own worktree", () => {
		const guard = literalGuard();

		assert.equal(guard.check("bash", { command: `cd ${OWN} && npm test -- ${OWN}/test/a.test.ts` }), null);
	});

	void it("catches the ~/ and the real-path spelling of a protected root", () => {
		const guard = literalGuard();

		assertBlocked(guard.check("bash", { command: "cat ~/repo/src/a.ts" }), "bash", "~/repo/src/a.ts");
		assertBlocked(guard.check("bash", { command: `cat ${PARENT_REAL}/src/a.ts` }), "bash", `${PARENT_REAL}/src/a.ts`);
		assertBlocked(guard.check("read", { path: "~/main/README.md" }), "read", "~/main/README.md");
	});

	void it("blocks any other tool with a protected path anywhere in its input", () => {
		const guard = literalGuard();

		const input = {
			dryRun: false,
			retries: 2,
			note: null,
			files: [{ name: "a", target: { location: `${PARENT}/src/a.ts` } }],
		};

		assertBlocked(guard.check("mcp__fs__write_files", input), "mcp__fs__write_files", `${PARENT}/src/a.ts`);
		assertBlocked(guard.check("mcp__fs__write_files", [MAIN]), "mcp__fs__write_files", MAIN);
		assertBlocked(guard.check("mcp__shell__run", `ls ${MAIN}`), "mcp__shell__run", MAIN);
		assert.equal(
			guard.check("mcp__fs__write_files", {
				dryRun: false,
				retries: 2,
				note: null,
				files: [{ name: "a", target: { location: `${OWN}/src/a.ts` } }],
			}),
			null,
		);
	});

	void it("checks every string of a file-tool or bash input that is not an object", () => {
		// Pi validates arguments before tool_call, so this input cannot arrive; the guard fails closed if it does.
		const guard = literalGuard();

		assertBlocked(guard.check("bash", `rm -rf ${PARENT}/src`), "bash", `${PARENT}/src`);
		assertBlocked(guard.check("write", [`${MAIN}/a.ts`]), "write", `${MAIN}/a.ts`);
	});

	void it("never blocks pi-subagents' own tools", () => {
		const guard = literalGuard();

		for (const tool of EXEMPT_TOOLS) {
			assert.equal(guard.check(tool, { task: `edit ${PARENT}/src/a.ts`, cwd: MAIN, path: PARENT }), null, tool);
		}
	});
});

void describe("worktree guard: block message", () => {
	void it("names the path and the own worktree and translates a parent path into the worktree", () => {
		const block = assertBlocked(
			literalGuard().check("write", { path: `${PARENT}/src/a.ts`, content: "" }),
			"write",
			`${PARENT}/src/a.ts`,
		);

		assert.equal(block.worktreeEquivalent, `${OWN}/src/a.ts`);
		assert.ok(block.message.includes(`${PARENT}/src/a.ts`), block.message);
		assert.ok(block.message.includes(OWN), block.message);
		assert.ok(block.message.includes(`${OWN}/src/a.ts`), block.message);
	});

	void it("translates the other spellings and other checkouts of the repository the same way", () => {
		const guard = literalGuard();

		assert.equal(guard.check("bash", { command: "cat ~/repo/src/a.ts" })?.worktreeEquivalent, `${OWN}/src/a.ts`);
		assert.equal(guard.check("bash", { command: `ls ${MAIN}/docs/` })?.worktreeEquivalent, `${OWN}/docs/`);
		assert.equal(guard.check("bash", { command: `cd ${PARENT_REAL}` })?.worktreeEquivalent, OWN);
	});

	void it("gives no equivalent for the worktree root or another child's worktree and says they are off limits", () => {
		const guard = literalGuard();

		for (const path of [WORKTREE_ROOT, `${SIBLING}/src/a.ts`, `${WORKTREE_ROOT}/other-repo-ffffffffffff/x`]) {
			const block = assertBlocked(guard.check("bash", { command: `ls ${path}` }), "bash", path);

			assert.equal(block.worktreeEquivalent, null, path);
			assert.ok(block.message.includes(path), block.message);
			assert.ok(block.message.includes(OWN), block.message);
			assert.match(block.message, /other children's worktrees are off limits/i);
		}
	});
});

void describe("worktree guard: path boundaries", () => {
	const guard = createWorktreeGuard({
		protectedRoots: ["/home/me/repo"],
		ownWorktree: "/wt/repo-0123456789ab/abcdef012345",
		ownWorktreeForms: ["/wt/repo-0123456789ab/abcdef012345"],
		exemptTools: [],
	});

	void it("does not match a longer folder name that starts with the root", () => {
		for (const command of ["ls /home/me/repo-worktrees/x", "cat /home/me/repository", "ls /home/me/repo.bak"]) {
			assert.equal(guard.check("bash", { command }), null, command);
		}
	});

	void it("matches the root at the end of the text, before a space, inside quotes, and with a trailing slash", () => {
		const cases: Array<[command: string, path: string]> = [
			["cd /home/me/repo", "/home/me/repo"],
			["cd /home/me/repo && ls", "/home/me/repo"],
			['cat "/home/me/repo"', "/home/me/repo"],
			["cat '/home/me/repo'", "/home/me/repo"],
			["ls /home/me/repo/", "/home/me/repo/"],
			["echo $(ls /home/me/repo)", "/home/me/repo"],
			["ls [/home/me/repo]", "/home/me/repo"],
			["cd /home/me/repo\nls", "/home/me/repo"],
		];

		for (const [command, path] of cases) {
			assertBlocked(guard.check("bash", { command }), "bash", path);
		}
	});

	void it("treats shell separators after the root as a boundary", () => {
		// Interpretation of "path boundary": a folder name never ends in a shell separator.
		for (const command of [
			"cd /home/me/repo;ls",
			"cd /home/me/repo&&ls",
			"ls /home/me/repo|wc",
			"PATH=/home/me/repo:x",
		]) {
			assertBlocked(guard.check("bash", { command }), "bash", "/home/me/repo");
		}
	});

	void it("stops the reported path at the first boundary after the root", () => {
		const block = assertBlocked(
			guard.check("bash", { command: 'cp "/home/me/repo/src/a.ts" ./a.ts' }),
			"bash",
			"/home/me/repo/src/a.ts",
		);

		assert.equal(block.worktreeEquivalent, "/wt/repo-0123456789ab/abcdef012345/src/a.ts");
	});
});

void describe("worktree guard: own worktree", () => {
	void it("never blocks paths below the own worktree although the worktree root is protected", () => {
		const guard = literalGuard();

		assert.equal(guard.check("bash", { command: `ls ${OWN}` }), null);
		assert.equal(guard.check("bash", { command: `ls ${OWN}/` }), null);
		assert.equal(guard.check("write", { path: `${OWN}/src/deep/a.ts`, content: "" }), null);
		assert.equal(guard.check("mcp__fs__read", { paths: [`${OWN}/a`, `"${OWN}/b"`] }), null);
	});

	void it("still blocks a protected path next to the own worktree in the same text", () => {
		const guard = literalGuard();

		assertBlocked(guard.check("bash", { command: `diff ${OWN}/a.ts ${SIBLING}/a.ts` }), "bash", `${SIBLING}/a.ts`);
		assertBlocked(guard.check("bash", { command: `cp ${OWN}/a.ts ${PARENT}/a.ts` }), "bash", `${PARENT}/a.ts`);
	});

	void it("does not treat a folder that only starts with the own worktree's name as the own worktree", () => {
		const guard = literalGuard();

		assertBlocked(guard.check("bash", { command: `ls ${OWN}0` }), "bash", `${OWN}0`);
	});
});

void describe("worktree guard: own worktree spellings (fix round 1)", () => {
	const write = { path: `${OWN_HOME_FORM}/src/a.ts`, content: "" };

	void it("spares the ~/ spelling of the own worktree when listProtectedRoots lists it", () => {
		const guard = createWorktreeGuard({
			protectedRoots: [...PROTECTED_ROOTS, OWN_HOME_FORM, "~/.pi/agent/worktrees"],
			ownWorktree: OWN,
			ownWorktreeForms: OWN_FORMS,
			exemptTools: [],
		});

		assert.equal(guard.check("write", write), null);
		assert.equal(guard.check("bash", { command: `cat ${OWN_HOME_FORM}/src/a.ts > ${OWN}/b.ts` }), null);
	});

	void it("spares it when only a protected ancestor in that spelling is left", () => {
		const guard = createWorktreeGuard({
			protectedRoots: [PARENT, "~/repo", "~/.pi/agent/worktrees"],
			ownWorktree: OWN,
			ownWorktreeForms: OWN_FORMS,
			exemptTools: [],
		});

		assert.equal(guard.check("write", write), null);

		const sibling = assertBlocked(
			guard.check("read", { path: "~/.pi/agent/worktrees/repo-0123456789ab/fedcba987654/a.ts" }),
			"read",
			"~/.pi/agent/worktrees/repo-0123456789ab/fedcba987654/a.ts",
		);

		assert.equal(sibling.worktreeEquivalent, null);
	});
});

void describe("worktree guard: dot components (fix round 1)", () => {
	void it("blocks a parent path spelled with ./ or repeated slashes and reports it as spelled", () => {
		const guard = literalGuard();

		const read = assertBlocked(
			guard.check("read", { path: "/home/me/./repo/src/a.ts" }),
			"read",
			"/home/me/./repo/src/a.ts",
		);

		assert.equal(read.worktreeEquivalent, `${OWN}/src/a.ts`);
		assert.ok(read.message.includes("/home/me/./repo/src/a.ts"), read.message);
		assertBlocked(
			guard.check("bash", { command: 'cat "/home/me/./repo/src/a.ts"' }),
			"bash",
			"/home/me/./repo/src/a.ts",
		);
		assertBlocked(
			guard.check("bash", { command: "cat <<'EOF' > /home/me/./repo/a.ts\nhello\nEOF" }),
			"bash",
			"/home/me/./repo/a.ts",
		);
		assertBlocked(guard.check("write", { path: "//home/me//repo/a.ts", content: "" }), "write", "//home/me//repo/a.ts");
		assertBlocked(guard.check("bash", { command: "cd /home/me/repo/." }), "bash", "/home/me/repo/.");
		assertBlocked(guard.check("read", { path: "~/./repo/a.ts" }), "read", "~/./repo/a.ts");
	});

	void it("spares an own-worktree path with ./ inserted below the worktree root", () => {
		const guard = literalGuard();

		assert.equal(
			guard.check("write", { path: `${WORKTREE_ROOT}/./repo-0123456789ab/./abcdef012345/src/a.ts`, content: "" }),
			null,
		);
		assert.equal(guard.check("bash", { command: `ls ${WORKTREE_ROOT}//repo-0123456789ab/abcdef012345/.` }), null);
	});

	void it("normalizes the configured roots the same way", () => {
		const guard = createWorktreeGuard({
			protectedRoots: ["/srv//repo/."],
			ownWorktree: "/wt/x/abcdef012345",
			ownWorktreeForms: ["/wt/./x/abcdef012345"],
			exemptTools: [],
		});

		assertBlocked(guard.check("read", { path: "/srv/repo/a.ts" }), "read", "/srv/repo/a.ts");
	});

	void it("leaves hidden folders and .. alone", () => {
		const guard = literalGuard();

		assert.equal(guard.check("read", { path: "/home/me/.repo/a.ts" }), null);
		assert.equal(guard.check("read", { path: "/home/me/..repo/a.ts" }), null);
	});
});

void describe("worktree guard: path starts (fix round 1)", () => {
	void it("ignores a protected root that is only the tail of a longer path", () => {
		const guard = literalGuard();

		assert.equal(guard.check("write", { path: `${OWN}/fixtures/home/me/repo/a.ts`, content: "" }), null);
		assert.equal(guard.check("read", { path: "/tmp/home/me/repo/a.ts" }), null);
		assert.equal(guard.check("bash", { command: "ls x~/repo/a" }), null);
	});

	void it("counts a root after a shell or assignment boundary as a path start", () => {
		const guard = literalGuard();

		for (const [command, path] of [
			["x=/home/me/repo/a", "/home/me/repo/a"],
			["cat</home/me/repo/a", "/home/me/repo/a"],
			["a,/home/me/repo/b", "/home/me/repo/b"],
			["true;/home/me/repo/run", "/home/me/repo/run"],
		]) {
			assertBlocked(guard.check("bash", { command }), "bash", path);
		}
	});

	void it("still blocks a separate parent path after an own-worktree path", () => {
		const guard = literalGuard();

		assertBlocked(guard.check("bash", { command: `cp ${OWN}/x /home/me/repo/x` }), "bash", "/home/me/repo/x");
		assertBlocked(
			guard.check("bash", { command: `cp ${OWN}/fixtures/home/me/repo/x /home/me/repo/x` }),
			"bash",
			"/home/me/repo/x",
		);
	});
});

void describe("worktree guard: closing brackets and file-tool paths (fix round 2)", () => {
	void it("counts a root after a closing bracket as a path start, as in a case pattern", () => {
		const guard = literalGuard();

		// `case x in x)/home/me/repo/run;; esac` runs the literal path; ] and } match the opening brackets.
		assertBlocked(
			guard.check("bash", { command: "case x in x)/home/me/repo/run;; esac" }),
			"bash",
			"/home/me/repo/run",
		);
		assertBlocked(guard.check("bash", { command: "[[ -d x ]]/home/me/repo/a" }), "bash", "/home/me/repo/a");
		assertBlocked(guard.check("bash", { command: "{ true; }/home/me/repo/a" }), "bash", "/home/me/repo/a");
	});

	void it("reads a file tool's path as one path, so separators inside it do not start another path", () => {
		const guard = literalGuard();

		for (const tool of ["write", "read", "edit", "ls", "grep", "find"]) {
			assert.equal(guard.check(tool, { path: `${OWN}/fixtures/name,/home/me/repo/a.ts` }), null, tool);
			assert.equal(guard.check(tool, { path: `${OWN}/fixtures/some name /home/me/repo/a.ts` }), null, tool);
		}

		assert.equal(guard.check("write", { path: `${OWN_HOME_FORM}/x;${PARENT}/a.ts`, content: "" }), null);
	});

	void it("blocks a file tool's path that lies in a protected root and reports the whole path", () => {
		const guard = literalGuard();

		assertBlocked(guard.check("write", { path: "/home/me/repo/a.ts", content: "" }), "write", "/home/me/repo/a.ts");

		const spaced = assertBlocked(
			guard.check("write", { path: "/home/me/repo/some name, v2.ts", content: "" }),
			"write",
			"/home/me/repo/some name, v2.ts",
		);

		assert.equal(spaced.worktreeEquivalent, `${OWN}/some name, v2.ts`);

		// In one path, "." followed by a space is a folder name (". name"), not a "." segment.
		const dotted = assertBlocked(
			guard.check("read", { path: "/home/me/repo/. name/a.ts" }),
			"read",
			"/home/me/repo/. name/a.ts",
		);

		assert.equal(dotted.worktreeEquivalent, `${OWN}/. name/a.ts`);
		assertBlocked(guard.check("ls", { path: "/home/me/./repo/." }), "ls", "/home/me/./repo/.");
		assert.equal(guard.check("read", { path: "notes/home/me/repo/a.ts" }), null, "a root inside a path is no match");
	});

	void it("translates a file tool's path from the innermost protected root, in any root order", () => {
		// A linked checkout inside the main checkout: the path lies in both roots, and the inner one is its checkout.
		const nested = `${MAIN}/.worktrees/feature`;

		for (const protectedRoots of [
			[MAIN, nested],
			[nested, MAIN],
		]) {
			const guard = createWorktreeGuard({
				protectedRoots,
				ownWorktree: OWN,
				ownWorktreeForms: OWN_FORMS,
				exemptTools: [],
			});

			const block = assertBlocked(
				guard.check("edit", { path: `${nested}/src/a.ts`, edits: [] }),
				"edit",
				`${nested}/src/a.ts`,
			);

			assert.equal(block.worktreeEquivalent, `${OWN}/src/a.ts`, protectedRoots.join(", "));
		}
	});

	void it("keeps scanning bash text for a separate parent argument", () => {
		const guard = literalGuard();

		assertBlocked(guard.check("bash", { command: `cp ${OWN}/x /home/me/repo/x` }), "bash", "/home/me/repo/x");
	});
});

/**
 * Pi resolves a file tool's path through resolveToCwd (dist/core/tools/path-utils.js) → normalizePath and
 * resolvePath (dist/utils/paths.js, Pi 1.4.0): Unicode spaces become spaces, one leading "@" is dropped, a
 * file:// URL becomes its path (fileURLToPath), and path.resolve folds ".", "..", and repeated "/".
 */
void describe("worktree guard: Pi's file-tool path aliases (fix round 3)", () => {
	void it("blocks @ and file:// spellings of a parent path and quotes them as written", () => {
		const guard = literalGuard();

		for (const tool of ["write", "edit", "read"]) {
			for (const path of ["@/home/me/repo/a.ts", "file:///home/me/repo/a.ts", "file://localhost/home/me/repo/a.ts"]) {
				const block = assertBlocked(guard.check(tool, { path, content: "", edits: [] }), tool, path);

				assert.equal(block.worktreeEquivalent, `${OWN}/a.ts`, `${tool} ${path}`);
				assert.ok(block.message.includes(path), block.message);
			}
		}
	});

	void it("allows @ and file:// spellings of an own-worktree path", () => {
		const guard = literalGuard();

		for (const tool of ["read", "write", "edit", "ls", "grep", "find"]) {
			for (const path of [`@${OWN}/a.ts`, `file://${OWN}/a.ts`, `@${OWN_HOME_FORM}/a.ts`]) {
				assert.equal(guard.check(tool, { path, content: "", edits: [] }), null, `${tool} ${path}`);
			}
		}
	});

	void it("treats an @-prefixed ~/ spelling like its base spelling", () => {
		const block = assertBlocked(
			literalGuard().check("write", { path: "@~/repo/a.ts", content: "" }),
			"write",
			"@~/repo/a.ts",
		);

		assert.equal(block.worktreeEquivalent, `${OWN}/a.ts`);
	});

	void it("follows the rest of Pi's literal resolution: percent-decoding, Unicode spaces, and ..", () => {
		const guard = literalGuard();

		const decoded = assertBlocked(
			guard.check("read", { path: "file:///home/me/re%70o/a%20b.ts" }),
			"read",
			"file:///home/me/re%70o/a%20b.ts",
		);

		assert.equal(decoded.worktreeEquivalent, `${OWN}/a b.ts`);
		assertBlocked(
			guard.check("write", { path: "/home/me/other/../repo/a.ts", content: "" }),
			"write",
			"/home/me/other/../repo/a.ts",
		);
		assertBlocked(
			guard.check("read", { path: "file:///home/me/x/../repo/a.ts" }),
			"read",
			"file:///home/me/x/../repo/a.ts",
		);

		const escape = assertBlocked(
			guard.check("write", { path: `${OWN}/../fedcba987654/a.ts`, content: "" }),
			"write",
			`${OWN}/../fedcba987654/a.ts`,
		);

		assert.equal(escape.worktreeEquivalent, null, "the path resolves into another child's worktree");
		assert.equal(guard.check("write", { path: `${OWN}/src/../a.ts`, content: "" }), null);

		const spaced = createWorktreeGuard({
			protectedRoots: ["/home/me/my repo"],
			ownWorktree: OWN,
			ownWorktreeForms: OWN_FORMS,
			exemptTools: [],
		});

		assertBlocked(
			spaced.check("write", { path: "/home/me/my\u00A0repo/a.ts", content: "" }),
			"write",
			"/home/me/my\u00A0repo/a.ts",
		);
	});

	void it("does not throw for a file URL that Pi rejects, so the call fails in Pi instead", () => {
		// fileURLToPath throws for another host or an encoded "/"; Pi's write then fails before touching a file.
		const guard = literalGuard();

		assert.equal(guard.check("write", { path: "file://example.com/home/me/repo/a.ts", content: "" }), null);
		assert.equal(guard.check("write", { path: "file:///home/me/repo%2Fa.ts", content: "" }), null);
	});
});

void describe("worktree guard: configuration", () => {
	void it("rejects an empty protected root, which would match every text", () => {
		assert.throws(
			() =>
				createWorktreeGuard({
					protectedRoots: [PARENT, ""],
					ownWorktree: OWN,
					ownWorktreeForms: OWN_FORMS,
					exemptTools: [],
				}),
			/protected root/,
		);
	});

	void it("rejects an empty own worktree, which would make every check loop forever", () => {
		assert.throws(
			() => createWorktreeGuard({ protectedRoots: [PARENT], ownWorktree: "", ownWorktreeForms: [], exemptTools: [] }),
			/own worktree/,
		);
		assert.throws(
			() =>
				createWorktreeGuard({
					protectedRoots: [PARENT],
					ownWorktree: OWN,
					ownWorktreeForms: [OWN, ""],
					exemptTools: [],
				}),
			/own worktree/,
		);
	});
});

void describe("worktree guard: roots of a real repository", () => {
	isolateGitForSuite();

	void it("protects every checkout of a linked parent in its real and ~/ forms and spares the own worktree", async () => {
		const outer = createTestDir();
		const home = join(outer, "home");
		mkdirSync(home, { recursive: true });
		const main = createCommittedRepository(join(home, "main"), { "src/a.ts": "export const a = 1;\n" });
		const parent = join(home, "parent");
		gitOut(main, ["worktree", "add", "--quiet", "-b", "parent", parent]);
		const worktreeRoot = join(home, ".pi", "agent", "worktrees");
		const own = join(worktreeRoot, "main-0123456789ab", "abcdef012345");
		const sibling = join(worktreeRoot, "main-0123456789ab", "fedcba987654");
		mkdirSync(join(worktreeRoot, "main-0123456789ab"), { recursive: true });
		gitOut(parent, ["worktree", "add", "--quiet", "--detach", own]);
		gitOut(parent, ["worktree", "add", "--quiet", "--detach", sibling]);
		const realOwn = realpathSync(own);
		const realMain = realpathSync(main);

		const ownForms = await pathForms(own, home);

		const guard = createWorktreeGuard({
			protectedRoots: [...(await listProtectedRoots(parent, home)), ...(await pathForms(worktreeRoot, home))],
			ownWorktree: realOwn,
			ownWorktreeForms: ownForms,
			exemptTools: EXEMPT_TOOLS,
		});

		// New (fix round 1): every spelling of the own worktree is spared, also the ~/ form listProtectedRoots lists.
		assert.ok(ownForms.includes("~/.pi/agent/worktrees/main-0123456789ab/abcdef012345"), ownForms.join(", "));

		for (const form of ownForms) {
			assert.equal(guard.check("write", { path: `${form}/src/a.ts`, content: "" }), null, form);
			assert.equal(guard.check("bash", { command: `cd ${form} && git status` }), null, form);
		}

		assert.equal(
			guard.check("bash", { command: "cat ~/.pi/agent/worktrees/main-0123456789ab/fedcba987654/src/a.ts" })
				?.worktreeEquivalent,
			null,
			"the ~/ spelling of another child's worktree is in the worktree area",
		);

		const mainBlock = assertBlocked(
			guard.check("bash", { command: `cat ${realMain}/src/a.ts` }),
			"bash",
			`${realMain}/src/a.ts`,
		);

		assert.equal(mainBlock.worktreeEquivalent, join(realOwn, "src", "a.ts"));
		assertBlocked(guard.check("bash", { command: "cat ~/main/src/a.ts" }), "bash", "~/main/src/a.ts");
		assertBlocked(guard.check("write", { path: "~/parent/src/a.ts", content: "" }), "write", "~/parent/src/a.ts");
		assert.equal(guard.check("write", { path: join(realOwn, "src", "a.ts"), content: `from ${realMain}` }), null);
		assert.equal(guard.check("bash", { command: `cd ${realOwn} && git status` }), null);

		const siblingBlock = assertBlocked(
			guard.check("bash", { command: `ls ${realpathSync(sibling)}/src` }),
			"bash",
			`${realpathSync(sibling)}/src`,
		);

		assert.equal(siblingBlock.worktreeEquivalent, null);
		assert.equal(guard.check(SUBAGENT_DONE_TOOL_NAME, { summary: `edited ${realMain}/src/a.ts` }), null);
	});
});
