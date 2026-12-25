import { buildChildLaunchPlan } from "../child-launch-plan.ts";
import { assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../../../test/support/index.ts";

function writeReviewSkill(dir: string) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "SKILL.md"), "---\nname: review\ndescription: Review.\n---\n\n# Review");

	return join(dir, "SKILL.md");
}

void describe("child launch plan", () => {
	void it("resolves model, runtime paths, and child capability facts in one place", async () => {
		const cwd = createTestDir();
		const parentSessionDir = join(cwd, "parent-sessions");

		const plan = await buildChildLaunchPlan({
			params: {
				name: "code-review",
				task: "review the diff",
				title: "Code review",
				agent: "reviewer",
				model: "provider/override:high",
				cwd: "launch-cwd",
			},
			agentDefs: {
				model: "provider/default",
				thinking: "low",
				tools: "read,bash",
				skills: "none",
				extensions: "none",
				denyTools: "bash",
				spawning: false,
				cwd: "agent-cwd",
				cwdBase: cwd,
			},
			parentCwd: cwd,
			parentSessionDir,
			parentModelRef: "provider/parent",
			parentThinking: "medium",
			modelRegistry: {
				getAvailable: () => [
					{
						provider: "provider",
						id: "override",
						thinkingLevelMap: { high: "high" },
					},
				],
			},
		});

		assert.equal(plan.effectiveModel, "provider/override");
		assert.equal(plan.effectiveThinking, "high");
		assert.equal(plan.effectiveModelRef, "provider/override:high");
		assert.equal(plan.runtimePaths.effectiveCwd, join(cwd, "launch-cwd"));
		assert.equal(plan.runtimePaths.targetCwdForSession, join(cwd, "launch-cwd"));
		assert.ok(plan.subagentSessionFile.startsWith(`${parentSessionDir}/`));

		assert.equal(plan.effectiveTools, "read,bash");
		assert.equal(plan.effectiveSkills, "none");
		assert.equal(plan.effectiveInjectSkills, undefined);
		assert.deepEqual(plan.effectiveExtensions, []);
		assert.deepEqual([...plan.denySet].toSorted(), ["bash", "subagent", "subagent_kill", "subagent_resume"]);
		assert.deepEqual(plan.skillLaunchPlan.launchArgs, ["--no-skills"]);
	});

	void it("reuses an unfiltered configured npm package from the child Pi root", async () => {
		const cwd = createTestDir();
		const agentDir = join(cwd, "agent-root");
		const packageRoot = join(agentDir, "npm", "node_modules", "pi-fancy-footer");
		mkdirSync(packageRoot, { recursive: true });
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				npmCommand: ["bun"],
				packages: ["npm:pi-fancy-footer"],
			}),
		);
		writeFileSync(
			join(packageRoot, "package.json"),
			JSON.stringify({
				name: "pi-fancy-footer",
				version: "1.4.0",
				pi: { extensions: ["src/index.ts"] },
			}),
		);

		const plan = await buildChildLaunchPlan({
			params: {
				name: "footer-check",
				task: "report the footer version",
				title: "Footer check",
				agent: "reviewer",
			},
			agentDefs: {
				extensions: "npm:pi-fancy-footer",
				env: `PI_CODING_AGENT_DIR=${agentDir}`,
			},
			parentCwd: cwd,
			parentSessionDir: join(cwd, "parent-sessions"),
			mode: "background",
		});

		assert.deepEqual(plan.effectiveExtensions, [packageRoot]);
	});

	void it("reuses an exactly configured Git package from the child Pi root", async () => {
		const cwd = createTestDir();
		const agentDir = join(cwd, "agent-root");
		const packageRoot = join(agentDir, "git", "github.com", "example", "footer-extension");
		mkdirSync(packageRoot, { recursive: true });
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ packages: ["git:github.com/example/footer-extension"] }),
		);
		writeFileSync(
			join(packageRoot, "package.json"),
			JSON.stringify({
				name: "footer-extension",
				version: "1.0.0",
				pi: { extensions: ["src/index.ts"] },
			}),
		);

		const plan = await buildChildLaunchPlan({
			params: {
				name: "footer-check",
				task: "report the footer version",
				title: "Footer check",
				agent: "reviewer",
			},
			agentDefs: {
				extensions: "git:github.com/example/footer-extension",
				env: `PI_CODING_AGENT_DIR=${agentDir}`,
			},
			parentCwd: cwd,
			parentSessionDir: join(cwd, "parent-sessions"),
			mode: "background",
		});

		assert.deepEqual(plan.effectiveExtensions, [packageRoot]);
	});

	void it("keeps Git on temporary resolution when the requested ref differs", async () => {
		const cwd = createTestDir();
		const agentDir = join(cwd, "agent-root");
		const packageRoot = join(agentDir, "git", "github.com", "example", "footer-extension");
		mkdirSync(packageRoot, { recursive: true });
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				packages: ["git:github.com/example/footer-extension@v2"],
			}),
		);
		writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "footer-extension", version: "2.0.0" }));

		const plan = await buildChildLaunchPlan({
			params: {
				name: "footer-check",
				task: "report the footer version",
				title: "Footer check",
				agent: "reviewer",
			},
			agentDefs: {
				extensions: "git:github.com/example/footer-extension@v1",
				env: `PI_CODING_AGENT_DIR=${agentDir}`,
			},
			parentCwd: cwd,
			parentSessionDir: join(cwd, "parent-sessions"),
			mode: "background",
		});

		assert.deepEqual(plan.effectiveExtensions, ["git:github.com/example/footer-extension@v1"]);
	});

	void it("keeps temporary resolution when a configured npm package is not installed", async () => {
		const cwd = createTestDir();
		const agentDir = join(cwd, "agent-root");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:missing-footer"] }));

		const plan = await buildChildLaunchPlan({
			params: {
				name: "footer-check",
				task: "report the footer version",
				title: "Footer check",
				agent: "reviewer",
			},
			agentDefs: {
				extensions: "npm:missing-footer",
				env: `PI_CODING_AGENT_DIR=${agentDir}`,
			},
			parentCwd: cwd,
			parentSessionDir: join(cwd, "parent-sessions"),
			mode: "background",
		});

		assert.deepEqual(plan.effectiveExtensions, ["npm:missing-footer"]);
	});

	void it("does not reuse project packages for an untrusted background child", async () => {
		const cwd = createTestDir();
		const agentDir = join(cwd, "agent-root");
		const projectPackageRoot = join(cwd, ".pi", "npm", "node_modules", "project-footer");
		mkdirSync(projectPackageRoot, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), "{}");
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:project-footer"] }));
		writeFileSync(
			join(projectPackageRoot, "package.json"),
			JSON.stringify({ name: "project-footer", version: "1.0.0" }),
		);

		const base = {
			params: {
				name: "footer-check",
				task: "report the footer version",
				title: "Footer check",
				agent: "reviewer",
			},
			agentDefs: {
				extensions: "npm:project-footer",
				trustProject: true,
				env: `PI_CODING_AGENT_DIR=${agentDir}`,
			},
			parentCwd: cwd,
			parentSessionDir: join(cwd, "parent-sessions"),
		};

		const background = await buildChildLaunchPlan({
			...base,
			mode: "background",
		});

		assert.deepEqual(background.effectiveExtensions, ["npm:project-footer"]);

		const interactive = await buildChildLaunchPlan({
			...base,
			mode: "interactive",
		});

		assert.deepEqual(interactive.effectiveExtensions, [projectPackageRoot]);
	});

	void it("resolves a named skill by the launched child's project trust, flags included", async () => {
		const cwd = createTestDir();
		const agentDir = join(cwd, "agent-root");
		const globalReview = writeReviewSkill(join(agentDir, "skills", "review"));
		const projectReview = writeReviewSkill(join(cwd, ".pi", "skills", "review"));

		const skillPath = async (mode: "background" | "interactive", trustProject: boolean, flags?: string) =>
			(
				await buildChildLaunchPlan({
					params: { name: "reviewer", task: "review", title: "Review", agent: "reviewer" },
					agentDefs: { skills: "review", trustProject, flags, env: `PI_CODING_AGENT_DIR=${agentDir}` },
					parentCwd: cwd,
					parentSessionDir: join(cwd, "parent-sessions"),
					mode,
				})
			).skillLaunchPlan.launchArgs.at(-1);

		assert.equal(await skillPath("interactive", true), projectReview);
		assert.equal(await skillPath("interactive", false), globalReview);
		assert.equal(await skillPath("background", true), globalReview);
		assert.equal(await skillPath("background", false, "--approve"), projectReview);
	});

	void it("honors final approval flags when resolving project packages", async () => {
		const cwd = createTestDir();
		const agentDir = join(cwd, "agent-root");
		const projectPackageRoot = join(cwd, ".pi", "npm", "node_modules", "project-footer");
		mkdirSync(projectPackageRoot, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), "{}");
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:project-footer"] }));
		writeFileSync(
			join(projectPackageRoot, "package.json"),
			JSON.stringify({ name: "project-footer", version: "1.0.0" }),
		);

		const plan = await buildChildLaunchPlan({
			params: {
				name: "footer-check",
				task: "report the footer version",
				title: "Footer check",
				agent: "reviewer",
			},
			agentDefs: {
				extensions: "npm:project-footer",
				flags: "--approve",
				env: `PI_CODING_AGENT_DIR=${agentDir}`,
			},
			parentCwd: cwd,
			parentSessionDir: join(cwd, "parent-sessions"),
			mode: "background",
		});

		assert.deepEqual(plan.effectiveExtensions, [projectPackageRoot]);
	});

	void it("keeps explicitly versioned npm sources on Pi's temporary resolver", async () => {
		const cwd = createTestDir();
		const agentDir = join(cwd, "agent-root");
		const packageRoot = join(agentDir, "npm", "node_modules", "pi-fancy-footer");
		mkdirSync(packageRoot, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-fancy-footer"] }));
		writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "pi-fancy-footer", version: "1.4.0" }));

		const plan = await buildChildLaunchPlan({
			params: {
				name: "footer-check",
				task: "report the footer version",
				title: "Footer check",
				agent: "reviewer",
			},
			agentDefs: {
				extensions: "npm:pi-fancy-footer@1.3.2",
				env: `PI_CODING_AGENT_DIR=${agentDir}`,
			},
			parentCwd: cwd,
			parentSessionDir: join(cwd, "parent-sessions"),
			mode: "background",
		});

		assert.deepEqual(plan.effectiveExtensions, ["npm:pi-fancy-footer@1.3.2"]);
	});

	void it("accepts Pi thinking levels and reads any other suffix as part of the model id", async () => {
		const cwd = createTestDir();

		const plan = await buildChildLaunchPlan({
			params: {
				name: "code-review",
				task: "review the diff",
				title: "Code review",
				agent: "reviewer",
				model: "zai-messages/glm-5.2:max",
			},
			agentDefs: {
				allowedModels: "zai-messages/glm-5.2:max",
			},
			parentCwd: cwd,
			parentSessionDir: join(cwd, "parent-sessions"),
			modelRegistry: {
				getAvailable: () => [
					{
						provider: "zai-messages",
						id: "glm-5.2",
						thinkingLevelMap: { max: "max" },
					},
				],
			},
		});

		assert.equal(plan.effectiveModel, "zai-messages/glm-5.2");
		assert.equal(plan.effectiveThinking, "max");
		assert.equal(plan.effectiveModelRef, "zai-messages/glm-5.2:max");

		const launchWithModel = (model: string) =>
			buildChildLaunchPlan({
				params: {
					name: "code-review",
					task: "review the diff",
					title: "Code review",
					agent: "reviewer",
					model,
				},
				agentDefs: null,
				parentCwd: cwd,
				parentSessionDir: join(cwd, "parent-sessions"),
				modelRegistry: {
					getAvailable: () => [
						{
							provider: "zai-messages",
							id: "glm-5.2",
							reasoning: true,
							thinkingLevelMap: { max: "max" },
						},
					],
				},
			});

		await assert.rejects(
			() => launchWithModel("zai-messages/glm-5.2:xhigh"),
			/does not support thinking level 'xhigh'.*Supported levels: off, minimal, low, medium, high, max/,
		);
		await assert.rejects(
			() => launchWithModel("zai-messages/glm-5.2:ultra"),
			/Unknown model override 'zai-messages\/glm-5\.2:ultra'/,
		);
	});

	void it("enforces allowed models after resolving bare model ids", async () => {
		const cwd = createTestDir();
		const parentSessionDir = join(cwd, "parent-sessions");

		const plan = await buildChildLaunchPlan({
			params: {
				name: "code-review",
				task: "review the diff",
				title: "Code review",
				agent: "reviewer",
				model: "glm-5.1:high",
			},
			agentDefs: {
				model: "zai-messages/glm-5-turbo:off",
				allowedModels: "zai-messages/glm-5.1:high",
			},
			parentCwd: cwd,
			parentSessionDir,
			parentModelRef: "zai-messages/glm-5-turbo",
			parentThinking: "medium",
			modelRegistry: {
				getAvailable: () => [
					{ provider: "zai-messages", id: "glm-5.1" },
					{ provider: "zai-messages", id: "glm-5-turbo" },
				],
			},
		});

		assert.equal(plan.effectiveModelRef, "zai-messages/glm-5.1:high");

		await assert.rejects(
			() =>
				buildChildLaunchPlan({
					params: {
						name: "code-review",
						task: "review the diff",
						title: "Code review",
						agent: "reviewer",
						model: "glm-5.1",
					},
					agentDefs: {
						allowedModels: "openai-ws/gpt-5.5:low",
					},
					parentCwd: cwd,
					parentSessionDir,
					parentModelRef: "zai-messages/glm-5-turbo",
					parentThinking: "medium",
					modelRegistry: {
						getAvailable: () => [
							{ provider: "zai-messages", id: "glm-5.1" },
							{ provider: "zai-messages", id: "glm-5-turbo" },
						],
					},
				}),
			/Model 'zai-messages\/glm-5\.1:medium' is not allowed for agent 'reviewer'/,
		);
	});

	void it("resolves bare agent default models before allowed model checks", async () => {
		const cwd = createTestDir();
		const parentSessionDir = join(cwd, "parent-sessions");

		const plan = await buildChildLaunchPlan({
			params: {
				name: "code-review",
				task: "review the diff",
				title: "Code review",
				agent: "reviewer",
			},
			agentDefs: {
				model: "glm-5.1:high",
				allowedModels: "openai-ws/gpt-5.5:low",
			},
			parentCwd: cwd,
			parentSessionDir,
			parentModelRef: "zai-messages/glm-5-turbo",
			parentThinking: "medium",
			modelRegistry: {
				getAvailable: () => [
					{ provider: "zai-messages", id: "glm-5.1" },
					{ provider: "zai-messages", id: "glm-5-turbo" },
				],
			},
		});

		assert.equal(plan.effectiveModelRef, "zai-messages/glm-5.1:high");
	});

	void it("passes bare agent default models through untouched without allowed-models", async () => {
		const cwd = createTestDir();
		const parentSessionDir = join(cwd, "parent-sessions");

		const plan = await buildChildLaunchPlan({
			params: {
				name: "code-review",
				task: "review the diff",
				title: "Code review",
				agent: "reviewer",
			},
			agentDefs: {
				model: "some-bare-model",
			},
			parentCwd: cwd,
			parentSessionDir,
			modelRegistry: {
				getAvailable: () => [{ provider: "zai-messages", id: "glm-5.1" }],
			},
		});

		assert.equal(plan.effectiveModel, "some-bare-model");
	});

	void it("treats allowed model refs without thinking as model-wide entries", async () => {
		const cwd = createTestDir();
		const parentSessionDir = join(cwd, "parent-sessions");

		const base = {
			params: {
				name: "code-review",
				task: "review the diff",
				title: "Code review",
				agent: "reviewer",
				model: "zai-messages/glm-5.1:high",
			},
			parentCwd: cwd,
			parentSessionDir,
		};

		await assert.doesNotReject(() =>
			buildChildLaunchPlan({
				...base,
				agentDefs: {
					model: "zai-messages/glm-5-turbo:off",
					allowedModels: "zai-messages/glm-5.1",
				},
			}),
		);

		await assert.rejects(
			() =>
				buildChildLaunchPlan({
					...base,
					agentDefs: {
						model: "zai-messages/glm-5-turbo:off",
						allowedModels: "zai-messages/glm-5.1:low",
					},
				}),
			/Model 'zai-messages\/glm-5\.1:high' is not allowed for agent 'reviewer'/,
		);
	});

	void it("allows the inherited parent model when no agent default is set", async () => {
		const cwd = createTestDir();
		const parentSessionDir = join(cwd, "parent-sessions");

		const plan = await buildChildLaunchPlan({
			params: {
				name: "code-review",
				task: "review the diff",
				title: "Code review",
				agent: "reviewer",
			},
			agentDefs: { allowedModels: "nahcrof/glm-5.1:off" },
			parentCwd: cwd,
			parentSessionDir,
			parentModelRef: "zai-messages/glm-5-turbo",
			parentThinking: "off",
			modelRegistry: {
				getAvailable: () => [
					{ provider: "zai-messages", id: "glm-5-turbo" },
					{ provider: "nahcrof", id: "glm-5.1" },
				],
			},
		});

		assert.equal(plan.effectiveModelRef, "zai-messages/glm-5-turbo:off");
	});

	void describe("thinking the resolved model does not support", () => {
		const plainModelRegistry = {
			getAvailable: () => [{ provider: "test-provider", id: "plain", reasoning: false }],
		};

		void it("rejects an explicit launch-time thinking level", async () => {
			const cwd = createTestDir();

			await assert.rejects(
				() =>
					buildChildLaunchPlan({
						params: {
							name: "code-review",
							task: "review the diff",
							title: "Code review",
							agent: "reviewer",
							model: "test-provider/plain",
							thinking: "high",
						},
						agentDefs: null,
						parentCwd: cwd,
						parentSessionDir: join(cwd, "parent-sessions"),
						modelRegistry: plainModelRegistry,
					}),
				/Model 'test-provider\/plain' does not support thinking level 'high'\. Supported levels: off\./,
			);
		});

		void it("drops a thinking level inherited from the agent file", async () => {
			const cwd = createTestDir();

			const plan = await buildChildLaunchPlan({
				params: {
					name: "code-review",
					task: "review the diff",
					title: "Code review",
					agent: "reviewer",
					model: "test-provider/plain",
				},
				agentDefs: { thinking: "high" },
				parentCwd: cwd,
				parentSessionDir: join(cwd, "parent-sessions"),
				modelRegistry: plainModelRegistry,
			});

			assert.equal(plan.effectiveModelRef, "test-provider/plain");
			assert.equal(plan.effectiveThinking, undefined);
		});

		void it("drops an inherited level from a bare agent default model that allowed-models resolves", async () => {
			const cwd = createTestDir();

			const plan = await buildChildLaunchPlan({
				params: { name: "code-review", task: "review the diff", title: "Code review", agent: "reviewer" },
				agentDefs: { model: "plain", thinking: "high", allowedModels: "other-provider/other-model" },
				parentCwd: cwd,
				parentSessionDir: join(cwd, "parent-sessions"),
				modelRegistry: plainModelRegistry,
			});

			assert.equal(plan.effectiveModelRef, "test-provider/plain");
			assert.equal(plan.effectiveThinking, undefined);
		});
	});

	void it("always allows a qualified agent default model that the registry does not list", async () => {
		const cwd = createTestDir();

		const plan = await buildChildLaunchPlan({
			params: { name: "code-review", task: "review the diff", title: "Code review", agent: "reviewer" },
			agentDefs: { model: "ext-provider/custom-model", allowedModels: "test-provider/listed-model" },
			parentCwd: cwd,
			parentSessionDir: join(cwd, "parent-sessions"),
			modelRegistry: {
				getAvailable: () => [{ provider: "test-provider", id: "listed-model" }],
			},
		});

		assert.equal(plan.effectiveModelRef, "ext-provider/custom-model");
	});

	void it("resolves modelSource: launch-override, agent, parent, or omitted", async () => {
		const cwd = createTestDir();

		const modelSource = async (
			override: { model?: string; thinking?: string },
			agentModel: string | undefined,
			parentModelRef: string | undefined,
		) =>
			(
				await buildChildLaunchPlan({
					params: { name: "child", task: "t", title: "T", agent: "helper", ...override },
					agentDefs: { model: agentModel },
					parentCwd: cwd,
					parentSessionDir: join(cwd, "parent-sessions"),
					parentModelRef,
				})
			).modelSource;

		assert.equal(await modelSource({ model: "p/m1" }, "p/agent", "p/parent"), "launch-override");
		assert.equal(await modelSource({ thinking: "high" }, undefined, "p/parent"), "launch-override");
		assert.equal(await modelSource({}, "p/agent", "p/parent"), "agent");
		assert.equal(await modelSource({}, undefined, "p/parent"), "parent");
		assert.equal(await modelSource({}, undefined, undefined), undefined);
	});
});
