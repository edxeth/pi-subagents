import { boundaryViolations } from "../support/fallow-zones.ts";
import { assert, describe, it } from "../support/index.ts";

const FEATURE = "export type Widget = { n: number };\n\nexport const widget: Widget = { n: 1 };\n";

function valueImport(specifier: string) {
	return `import { widget } from "${specifier}";\n\nexport const value = widget;\n`;
}

function typeImport(specifier: string) {
	return `import type { Widget } from "${specifier}";\n\nexport const value: Widget | null = null;\n`;
}

void describe("folder direction zones (imports point from volatile to stable)", () => {
	void it("reports a value import from a stable file into a feature, the pi-free files on both sides included", () => {
		const violations = boundaryViolations({
			"src/panel/widget.ts": FEATURE,
			"src/worktree/lifecycle/run-end.ts": FEATURE,
			"src/vf/flatten.ts": FEATURE,
			"src/new-folder/widget.ts": FEATURE,
			"src/mux/poll.ts": valueImport("../panel/widget.ts"),
			"src/settings/defaults.ts": valueImport("../worktree/lifecycle/run-end.ts"),
			"src/text/lines.ts": valueImport("../vf/flatten.ts"),
			"src/worktree/paths.ts": valueImport("../vf/flatten.ts"),
			"src/trace.ts": valueImport("./new-folder/widget.ts"),
		});

		assert.deepEqual(violations, [
			"src/mux/poll.ts -> src/panel/widget.ts",
			"src/settings/defaults.ts -> src/worktree/lifecycle/run-end.ts",
			"src/text/lines.ts -> src/vf/flatten.ts",
			"src/trace.ts -> src/new-folder/widget.ts",
			"src/worktree/paths.ts -> src/vf/flatten.ts",
		]);
	});

	void it("allows a type import from a stable file into a feature, and every import between features or into stable files", () => {
		const violations = boundaryViolations({
			"src/panel/widget.ts": FEATURE,
			"src/text/lines.ts": FEATURE,
			"src/process/pid-liveness.ts": FEATURE,
			"src/mux/poll.ts": typeImport("../panel/widget.ts"),
			"src/session/session.ts": typeImport("../panel/widget.ts"),
			"src/manager/view.ts": valueImport("../panel/widget.ts"),
			"src/jobs/rows.ts": valueImport("../text/lines.ts"),
			"src/worktree/lifecycle/stop.ts": valueImport("../../process/pid-liveness.ts"),
			"src/tools/policy.ts": valueImport("../process/pid-liveness.ts"),
		});

		assert.deepEqual(violations, []);
	});

	void it("reports every import of the composition root from a folder, type imports included", () => {
		const violations = boundaryViolations({
			"src/subagents.ts": FEATURE,
			"src/panel/value.ts": valueImport("../subagents.ts"),
			"src/panel/type.ts": typeImport("../subagents.ts"),
			"src/mux/type.ts": typeImport("../subagents.ts"),
			"src/worktree/type.ts": typeImport("../subagents.ts"),
			"src/worktree/lifecycle/value.ts": valueImport("../../subagents.ts"),
			"src/vf/flatten.ts": typeImport("../subagents.ts"),
		});

		assert.deepEqual(violations, [
			"src/mux/type.ts -> src/subagents.ts",
			"src/panel/type.ts -> src/subagents.ts",
			"src/panel/value.ts -> src/subagents.ts",
			"src/vf/flatten.ts -> src/subagents.ts",
			"src/worktree/lifecycle/value.ts -> src/subagents.ts",
			"src/worktree/type.ts -> src/subagents.ts",
		]);
	});
});
