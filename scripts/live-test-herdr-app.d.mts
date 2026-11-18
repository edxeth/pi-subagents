export interface LiveRunContext {
	tmpRoot: string;
	configDir: string;
	sessionDir: string;
	model: string;
}

export interface RootPiOptions {
	cwd?: string;
	piBin?: string;
	env?: Record<string, string>;
	args?: string[];
	print?: string;
}

export function rootPiCommand(ctx: LiveRunContext, options?: RootPiOptions): string;
export function footerOf(screen: string): string;
