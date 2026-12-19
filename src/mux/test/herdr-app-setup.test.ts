import { mkdirSync } from "node:fs";
import { afterEach, assert, createTestDir, describe, it, join, writeExecutable } from "../../../test/support/index.ts";
import { isHerdrAppSetup } from "../herdr-app-setup.ts";

const savedHome = process.env.HOME;

function useHerdrAppPane() {
	const bin = createTestDir();
	writeExecutable(bin, "herdr-core", "#!/bin/sh\nexit 0\n");
	const appHome = join(createTestDir(), "herdr-app");
	mkdirSync(appHome);
	process.env.PATH = bin;
	process.env.HC_TERMINAL_ID = "t1";
	process.env.HERDR_APP_HOME = appHome;
	delete process.env.HERDR_ENV;
	delete process.env.HERDR_PANE_ID;
	process.env.TERM_PROGRAM = "ghostty";

	return { bin, appHome };
}

void describe("Herdr app setup check", () => {
	afterEach(() => {
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
	});

	void it("holds in a Herdr app pane", () => {
		useHerdrAppPane();

		assert.equal(isHerdrAppSetup(), true);
	});

	void it("needs a herdr-core terminal: HC_TERMINAL_ID and herdr-core on PATH", () => {
		useHerdrAppPane();
		delete process.env.HC_TERMINAL_ID;
		assert.equal(isHerdrAppSetup(), false);

		useHerdrAppPane();
		process.env.PATH = createTestDir();
		assert.equal(isHerdrAppSetup(), false);
	});

	void it("needs the Herdr app on this machine: its HERDR_APP_HOME folder", () => {
		const { appHome } = useHerdrAppPane();
		process.env.HERDR_APP_HOME = join(appHome, "missing");
		assert.equal(isHerdrAppSetup(), false);

		process.env.HERDR_APP_HOME = appHome;
		assert.equal(isHerdrAppSetup(), true);
	});

	void it("finds the app home in ~/.config/herdr-app when HERDR_APP_HOME is unset", () => {
		useHerdrAppPane();
		delete process.env.HERDR_APP_HOME;
		const home = createTestDir();
		process.env.HOME = home;
		assert.equal(isHerdrAppSetup(), false);

		mkdirSync(join(home, ".config", "herdr-app"), { recursive: true });
		assert.equal(isHerdrAppSetup(), true);
	});

	void it("counts an executable herdr-app on PATH as the installed app, without an app home folder", () => {
		const { bin, appHome } = useHerdrAppPane();
		process.env.HERDR_APP_HOME = join(appHome, "missing");
		writeExecutable(bin, "herdr-app", "#!/bin/sh\nexit 0\n");

		assert.equal(isHerdrAppSetup(), true);
	});

	void it("reads an empty PATH entry as the current folder, as the shell does", () => {
		const { appHome } = useHerdrAppPane();
		const cwd = process.cwd();
		const here = createTestDir();
		writeExecutable(here, "herdr-core", "#!/bin/sh\nexit 0\n");
		writeExecutable(here, "herdr-app", "#!/bin/sh\nexit 0\n");
		process.env.HERDR_APP_HOME = join(appHome, "missing");
		process.env.PATH = `:${createTestDir()}`;
		process.chdir(here);

		try {
			assert.equal(isHerdrAppSetup(), true);
		} finally {
			process.chdir(cwd);
		}
	});

	void it("refuses a Herdr TUI pane: TERM_PROGRAM=herdr with HERDR_PANE_ID set", () => {
		useHerdrAppPane();
		process.env.TERM_PROGRAM = "herdr";
		process.env.HERDR_ENV = "1";
		process.env.HERDR_PANE_ID = "p1";
		assert.equal(isHerdrAppSetup(), false);

		process.env.HERDR_PANE_ID = "";
		assert.equal(isHerdrAppSetup(), true);
	});

	void it("accepts an app pane whose herdr-core server, started in a Herdr TUI pane, leaked HERDR_ENV and HERDR_PANE_ID", () => {
		useHerdrAppPane();
		process.env.HERDR_ENV = "1";
		process.env.HERDR_PANE_ID = "p1";

		assert.equal(isHerdrAppSetup(), true);
	});
});
