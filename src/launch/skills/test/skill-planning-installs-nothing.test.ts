import {
	assert,
	createTestDir,
	describe,
	existsSync,
	it,
	join,
	mkdirSync,
	writeFileSync,
} from "../../../../test/support/index.ts";
import { buildSkillLaunchPlanForTest } from "../../../../test/support/project.ts";
import { buildSourceSkillLaunchArgs } from "../skills.ts";

const PI_TEMPORARY_NPM_FOLDER = "f35b2129";

function writePackage(root: string, skillName: string) {
	const skillDir = join(root, "skills", skillName);
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ name: skillName, version: "1.0.0", pi: { skills: ["./skills"] } }),
	);
	const filePath = join(skillDir, "SKILL.md");
	writeFileSync(filePath, `---\nname: ${skillName}\ndescription: ${skillName} skill.\n---\n\n# ${skillName}`);

	return filePath;
}

function fixture() {
	const root = createTestDir();
	const agentDir = join(root, "agent");
	const project = join(root, "project");
	mkdirSync(project, { recursive: true });

	const userPackageSkill = writePackage(
		join(agentDir, "npm", "node_modules", "installed-user-package"),
		"user-package-skill",
	);

	const temporarySkill = writePackage(
		join(agentDir, "tmp", "extensions", "npm", PI_TEMPORARY_NPM_FOLDER, "node_modules", "installed-extension"),
		"temporary-extension-skill",
	);

	const localSkill = writePackage(join(root, "local-extension"), "local-extension-skill");
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({
			packages: ["npm:inert-missing-user-package", "npm:installed-user-package"],
			npmCommand: [join(root, "no-such-npm-command")],
		}),
	);

	return {
		agentDir,
		project,
		userPackageSkill,
		temporarySkill,
		localSkill,
		extensionSpecs: ["npm:inert-missing-extension", "npm:installed-extension", join(root, "local-extension")],
		installRootsCreated: () =>
			[
				join(agentDir, "npm", "package.json"),
				join(agentDir, "tmp", "extensions", "npm", PI_TEMPORARY_NPM_FOLDER, "package.json"),
			].filter(existsSync),
	};
}

function skillPaths(launchArgs: readonly string[]) {
	return launchArgs.filter((_, index) => launchArgs[index - 1] === "--skill");
}

void describe("skill planning in the parent", () => {
	void it("finds skills of installed packages and extension specs without installing a missing one", async () => {
		const f = fixture();

		const plan = await buildSkillLaunchPlanForTest(
			"user-package-skill, temporary-extension-skill, local-extension-skill",
			undefined,
			f.project,
			f.agentDir,
			f.extensionSpecs,
		);

		assert.deepEqual(skillPaths(plan.launchArgs), [f.userPackageSkill, f.temporarySkill, f.localSkill]);
		assert.deepEqual(f.installRootsCreated(), [], "no install was started for a missing package");
	});

	void it("lists a skills: all worktree child's installed package skills without installing a missing one", async () => {
		const f = fixture();
		const allPlan = await buildSkillLaunchPlanForTest("all", undefined, f.project, f.agentDir);

		const args = await buildSourceSkillLaunchArgs(allPlan, {
			cwd: f.project,
			agentDir: f.agentDir,
			extensionSpecs: f.extensionSpecs,
			projectTrusted: false,
		});

		for (const skill of [f.userPackageSkill, f.temporarySkill, f.localSkill]) {
			assert.ok(skillPaths(args).includes(skill), `${skill} in ${args.join(" ")}`);
		}

		assert.deepEqual(f.installRootsCreated(), []);
	});
});
