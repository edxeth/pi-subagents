export const originalArgv = process.argv;

process.argv = [process.argv[0] ?? "node", "pi", "@/tmp/pi-started-with-prompt-task.md"];
