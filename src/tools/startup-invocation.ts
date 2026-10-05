/** True from process start until the startup prompt's launches finish; cleared by `markInitialPromptLaunchComplete`. */
let initialPromptLaunchActive = isInitialPromptInvocation();

export function isOneShotPromptInvocation(argv = process.argv): boolean {
	for (let i = 2; i < argv.length; i++) {
		const arg = argv[i];

		if (arg === "--print" || arg === "-p") return true;

		if (arg === "--mode" && (argv[i + 1] === "json" || argv[i + 1] === "rpc")) {
			return true;
		}
	}

	return false;
}

function hasInitialPromptArgument(argv = process.argv): boolean {
	const optionsWithValue = new Set([
		"--provider",
		"--model",
		"--api-key",
		"--system-prompt",
		"--append-system-prompt",
		"--mode",
		"--name",
		"-n",
		"--session",
		"--session-id",
		"--fork",
		"--session-dir",
		"--models",
		"--tools",
		"-t",
		"--exclude-tools",
		"-xt",
		"--extension",
		"-e",
		"--skill",
		"--prompt-template",
		"--theme",
		"--thinking",
		"--tui-mode",
		"--export",
		"--list-models",
	]);

	for (let i = 2; i < argv.length; i++) {
		const arg = argv[i];

		if (arg === "--") return i + 1 < argv.length;

		if (optionsWithValue.has(arg)) {
			i++;
			continue;
		}

		if (arg.startsWith("-")) continue;

		if (arg.startsWith("@")) continue;

		return true;
	}

	return false;
}

export function isInitialPromptInvocation(argv = process.argv): boolean {
	return !isOneShotPromptInvocation(argv) && hasInitialPromptArgument(argv);
}

export function markInitialPromptLaunchComplete(): void {
	initialPromptLaunchActive = false;
}

/**
 * A session with no durable turn for later steer delivery: no UI, or a
 * one-shot `pi -p` / `--mode json|rpc` run. Every launch in it is awaited, so
 * no helper ever reports later.
 */
export function isHeadlessLaunchSession(hasUI: boolean, argv = process.argv): boolean {
	return !hasUI || isOneShotPromptInvocation(argv);
}

export function shouldForceSynchronousLaunch(hasUI: boolean, argv = process.argv): boolean {
	const startupPromptActive = argv === process.argv ? initialPromptLaunchActive : isInitialPromptInvocation(argv);

	return isHeadlessLaunchSession(hasUI, argv) || startupPromptActive;
}
