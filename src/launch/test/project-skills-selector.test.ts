import { assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../../../test/support/index.ts";
import { buildSkillLaunchPlanForTest, getPersistedSessionParityArgsForTest } from "../../../test/support/project.ts";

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

function plan(
	f: ReturnType<typeof fixture>,
	skills: string,
	inject?: string,
	projectTrusted: boolean | undefined = true,
) {
	return buildSkillLaunchPlanForTest(skills, inject, f.project, f.agentDir, undefined, projectTrusted);
}

void describe("skills: @project selector", () => {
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

	void it("expands to no project skill when the child does not trust the project, keeping named lookup", async () => {
		const f = fixture();
		const review = f.projectPi("review");
		f.projectAgents("lint");
		const torpathy = f.global("torpathy");

		assert.deepEqual((await plan(f, "@project", undefined, false)).launchArgs, ["--no-skills"]);
		assert.deepEqual(
			skillPaths((await plan(f, "torpathy, review, @project", undefined, false)).launchArgs),
			[torpathy, review],
			"named skills resolve as before; only the selector follows the child's trust",
		);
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

	void it("expands the selector on resume under the trust of the resumed child", async () => {
		const f = fixture();
		const review = f.projectPi("review");

		const resumeArgs = (mode: "background" | "interactive", trustProject: boolean) =>
			getPersistedSessionParityArgsForTest({
				version: 1,
				mode,
				trustProject,
				skills: "@project",
				denyTools: [],
				agentConfigDir: f.agentDir,
				cwd: f.project,
			});

		assert.deepEqual(skillPaths(await resumeArgs("interactive", true)), [review]);
		assert.deepEqual(skillPaths(await resumeArgs("interactive", false)), []);
		assert.deepEqual(
			skillPaths(await resumeArgs("background", true)),
			[],
			"a background child never trusts the project",
		);
		assert.ok((await resumeArgs("background", true)).includes("--no-skills"));
	});

	void it("refuses to expand the selector when the caller passes no project trust", async () => {
		const f = fixture();
		f.projectPi("review");

		await assert.rejects(
			() => buildSkillLaunchPlanForTest("@project", undefined, f.project, f.agentDir),
			/without the child's project trust/,
		);
	});
});
