import {
	afterEach,
	assert,
	beforeEach,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	writeFileSync,
} from "../../../../test/support/index.ts";
import { buildSkillLaunchPlanForTest } from "../../../../test/support/project.ts";
import { buildSourceSkillLaunchArgs } from "../skills.ts";
import { getPersistedSessionParityArgs } from "../../prep.ts";

function writeSkill(skillsDir: string, name: string) {
	const skillDir = join(skillsDir, name);
	mkdirSync(skillDir, { recursive: true });
	const filePath = join(skillDir, "SKILL.md");
	writeFileSync(filePath, `---\nname: ${name}\ndescription: ${name} skill.\n---\n\n# ${name}`);

	return filePath;
}

function skillPaths(launchArgs: readonly string[]) {
	return launchArgs.filter((_, index) => launchArgs[index - 1] === "--skill");
}

function fixture() {
	const project = createTestDir();
	const agentDir = createTestDir();

	return {
		project,
		agentDir,
		projectPi: (name: string) => writeSkill(join(project, ".pi", "skills"), name),
		projectAgents: (name: string) => writeSkill(join(project, ".agents", "skills"), name),
		global: (name: string) => writeSkill(join(agentDir, "skills"), name),
	};
}

function plan(f: ReturnType<typeof fixture>, skills: string, inject?: string, projectTrusted = false) {
	return buildSkillLaunchPlanForTest(skills, inject, f.project, f.agentDir, undefined, projectTrusted);
}

function writeInertProjectSettings(f: ReturnType<typeof fixture>) {
	const settingsSkill = writeSkill(join(f.project, "settings-skills"), "settings-skill");
	const packageDir = join(f.project, "local-package");
	const packageSkill = writeSkill(join(packageDir, "skills"), "package-skill");
	writeFileSync(
		join(packageDir, "package.json"),
		JSON.stringify({ name: "local-package", pi: { skills: ["./skills"] } }),
	);
	mkdirSync(join(f.project, ".pi"), { recursive: true });
	writeFileSync(
		join(f.project, ".pi", "settings.json"),
		JSON.stringify({
			skills: ["../settings-skills"],
			packages: ["../local-package"],
			npmCommand: [join(f.project, "no-such-npm-command")],
		}),
	);

	return { settingsSkill, packageSkill };
}

void describe("skills: @project selector", () => {
	const savedHome = process.env.HOME;
	beforeEach(() => {
		process.env.HOME = createTestDir();
	});
	afterEach(() => {
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
	});

	void it("adds the project-scope skills from .pi/skills and .agents/skills to named skills, without global ones", async () => {
		const f = fixture();
		const torpathy = f.global("torpathy");
		f.global("unlisted-global");
		const review = f.projectPi("review");
		const lint = f.projectAgents("lint");

		const result = await plan(f, "torpathy, @project");

		assert.equal(result.launchArgs[0], "--no-skills");
		assert.deepEqual(new Set(skillPaths(result.launchArgs)), new Set([torpathy, review, lint]));
		assert.equal(skillPaths(result.launchArgs).length, 3);
		assert.equal(skillPaths(result.launchArgs)[0], torpathy, "the named entry keeps its place before the selector");
	});

	void it("lists a project skill that is also named once", async () => {
		const f = fixture();
		const review = f.projectPi("review");
		const lint = f.projectPi("lint");

		const result = await plan(f, "review, @project, lint");

		assert.deepEqual(skillPaths(result.launchArgs).toSorted(), [lint, review].toSorted());
		assert.deepEqual(result.availability.mode === "only" ? result.availability.names.toSorted() : [], [
			"lint",
			"review",
		]);
	});

	void it("starts a `skills: @project` child without skills when the project has none", async () => {
		const f = fixture();
		f.global("torpathy");

		const result = await plan(f, "@project");

		assert.deepEqual(result.launchArgs, ["--no-skills"]);
	});

	void it("expands to the project's skill files without the child's project trust", async () => {
		const f = fixture();
		const review = f.projectPi("review");
		const lint = f.projectAgents("lint");
		const torpathy = f.global("torpathy");

		assert.deepEqual(new Set(skillPaths((await plan(f, "@project")).launchArgs)), new Set([review, lint]));
		assert.deepEqual(skillPaths((await plan(f, "torpathy, review, @project")).launchArgs), [torpathy, review, lint]);
	});

	void it("plans for an untrusted child without the project's settings, so its skills and packages never apply", async () => {
		const f = fixture();
		const review = f.projectPi("review");
		writeInertProjectSettings(f);

		assert.deepEqual(skillPaths((await plan(f, "@project")).launchArgs), [review]);
		await assert.rejects(() => plan(f, "settings-skill"), /Unknown skill: settings-skill/);
		await assert.rejects(() => plan(f, "package-skill"), /Unknown skill: package-skill/);
	});

	void it("resolves a trusting child's named skills from the project's settings and installed packages, @project staying directory-only", async () => {
		const f = fixture();
		const review = f.projectPi("review");
		const { settingsSkill, packageSkill } = writeInertProjectSettings(f);

		assert.deepEqual(skillPaths((await plan(f, "settings-skill, package-skill", "settings-skill", true)).launchArgs), [
			settingsSkill,
			packageSkill,
		]);
		assert.deepEqual(skillPaths((await plan(f, "@project", undefined, true)).launchArgs), [review]);
	});

	void it("keeps a named global skill for an untrusted child although the project has a skill of the same name", async () => {
		const f = fixture();
		const globalReview = f.global("review");
		f.projectPi("review");
		const lint = f.projectAgents("lint");

		const named = await plan(f, "review", "review");
		assert.deepEqual(skillPaths(named.launchArgs), [globalReview]);
		assert.deepEqual(
			named.injectSkills.map((skill) => skill.filePath),
			[globalReview],
		);
		assert.deepEqual(
			(await plan(f, "all", "review")).injectSkills.map((skill) => skill.filePath),
			[globalReview],
		);
		assert.deepEqual(skillPaths((await plan(f, "@project, review")).launchArgs), [lint, globalReview]);
	});

	void it("resolves a named skill to the project's copy for a child that trusts the project, as that child loads it", async () => {
		const f = fixture();
		f.global("review");
		const projectReview = f.projectPi("review");

		const named = await plan(f, "review", "review", true);
		assert.deepEqual(skillPaths(named.launchArgs), [projectReview]);
		assert.deepEqual(
			named.injectSkills.map((skill) => skill.filePath),
			[projectReview],
		);
	});

	void it("gives a skills: all worktree child the project's skills, settings and installed packages included, only under its trust", async () => {
		const f = fixture();
		const review = f.projectPi("review");
		const torpathy = f.global("torpathy");
		const projectSettingsSkills = writeInertProjectSettings(f);
		const allPlan = await plan(f, "all");

		const sourceArgsInFixture = async (projectTrusted: boolean) =>
			skillPaths(
				await buildSourceSkillLaunchArgs(allPlan, {
					cwd: f.project,
					agentDir: f.agentDir,
					extensionSpecs: undefined,
					projectTrusted,
				}),
			).filter((path) => path.startsWith(f.project) || path.startsWith(f.agentDir));

		const { settingsSkill, packageSkill } = projectSettingsSkills;
		assert.deepEqual(
			new Set(await sourceArgsInFixture(true)),
			new Set([review, torpathy, settingsSkill, packageSkill]),
		);
		assert.deepEqual(await sourceArgsInFixture(false), [torpathy]);
	});

	void it("sees a project skill added after an earlier launch", async () => {
		const f = fixture();
		const review = f.projectPi("review");
		assert.deepEqual(skillPaths((await plan(f, "@project")).launchArgs), [review]);

		const lint = f.projectPi("lint");

		assert.deepEqual(skillPaths((await plan(f, "@project")).launchArgs).toSorted(), [lint, review].toSorted());
	});

	void it("still rejects a missing named skill next to the selector", async () => {
		const f = fixture();
		f.projectPi("review");

		await assert.rejects(() => plan(f, "missing, @project"), /Unknown skill: missing/);
	});

	void it("injects a named skill the selector made available and rejects the selector in inject-skills", async () => {
		const f = fixture();
		f.projectPi("review");
		f.global("torpathy");

		assert.deepEqual((await plan(f, "@project", "review")).injectNames, ["review"]);
		await assert.rejects(() => plan(f, "@project", "torpathy"), /Cannot inject unavailable skill: torpathy/);
		await assert.rejects(() => plan(f, "@project", "@project"), /inject-skills does not accept selectors/);
		await assert.rejects(() => plan(f, "all", "@project"), /inject-skills does not accept selectors/);
		await assert.rejects(() => plan(f, "none", "@project"), /inject-skills does not accept selectors/);
	});

	void it("keeps annotations of named skills and rejects one on the selector", async () => {
		const f = fixture();
		f.projectPi("review");
		f.projectPi("lint");

		assert.equal((await plan(f, "review=manual, @project")).visibilitySpec, "review=manual");
		await assert.rejects(() => plan(f, "@project=auto"), /only valid on named skills/);
	});

	void it("rejects an unknown selector and mixing the selector with all or none", async () => {
		const f = fixture();
		f.projectPi("review");

		await assert.rejects(() => plan(f, "@user"), /Unknown skills selector: @user/);
		await assert.rejects(() => plan(f, "@project, all"), /do not mix these forms/);
		await assert.rejects(() => plan(f, "none, @project"), /do not mix these forms/);
	});

	void it("expands the selector on resume whatever the trust of the resumed child", async () => {
		const f = fixture();
		const review = f.projectPi("review");

		const resumeArgs = (mode: "background" | "interactive", trustProject: boolean) =>
			getPersistedSessionParityArgs({
				version: 1,
				mode,
				trustProject,
				skills: "@project",
				denyTools: [],
				agentConfigDir: f.agentDir,
				cwd: f.project,
			});

		assert.deepEqual(skillPaths(await resumeArgs("interactive", true)), [review]);
		assert.deepEqual(skillPaths(await resumeArgs("interactive", false)), [review]);
		assert.deepEqual(
			skillPaths(await resumeArgs("background", true)),
			[review],
			"a background child, which never trusts the project, still gets the project's skills",
		);
		assert.ok((await resumeArgs("background", true)).includes("--no-skills"));
	});

	void it("resolves a named skill on resume by the trust of the resumed child", async () => {
		const f = fixture();
		const globalReview = f.global("review");
		const projectReview = f.projectPi("review");

		const resumeArgs = (mode: "background" | "interactive", trustProject: boolean) =>
			getPersistedSessionParityArgs({
				version: 1,
				mode,
				trustProject,
				skills: "review",
				denyTools: [],
				agentConfigDir: f.agentDir,
				cwd: f.project,
			});

		assert.deepEqual(skillPaths(await resumeArgs("interactive", true)), [projectReview]);
		assert.deepEqual(skillPaths(await resumeArgs("interactive", false)), [globalReview]);
		assert.deepEqual(skillPaths(await resumeArgs("background", true)), [globalReview]);
	});
});
