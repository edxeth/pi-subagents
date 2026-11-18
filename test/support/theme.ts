import { type KeybindingHints, Theme, type ThemeBg, type ThemeColor } from "@earendil-works/pi-coding-agent";

export const RENDERER_THEME_FOREGROUND: Record<
	Exclude<ThemeColor, "scrollbarTrack" | "scrollbarThumb" | "searchMatchText" | "thinkingMax">,
	string
> = {
	accent: "#aaaaaa",
	border: "#aaaaaa",
	borderAccent: "#aaaaaa",
	borderMuted: "#aaaaaa",
	success: "#aaaaaa",
	error: "#aaaaaa",
	warning: "#aaaaaa",
	muted: "#aaaaaa",
	dim: "#aaaaaa",
	text: "#aaaaaa",
	thinkingText: "#aaaaaa",
	userMessageText: "#aaaaaa",
	customMessageText: "#aaaaaa",
	customMessageLabel: "#aaaaaa",
	toolTitle: "#aaaaaa",
	toolOutput: "#aaaaaa",
	mdHeading: "#aaaaaa",
	mdLink: "#aaaaaa",
	mdLinkUrl: "#aaaaaa",
	mdCode: "#aaaaaa",
	mdCodeBlock: "#aaaaaa",
	mdCodeBlockBorder: "#aaaaaa",
	mdQuote: "#aaaaaa",
	mdQuoteBorder: "#aaaaaa",
	mdHr: "#aaaaaa",
	mdListBullet: "#aaaaaa",
	toolDiffAdded: "#aaaaaa",
	toolDiffRemoved: "#aaaaaa",
	toolDiffContext: "#aaaaaa",
	syntaxComment: "#aaaaaa",
	syntaxKeyword: "#aaaaaa",
	syntaxFunction: "#aaaaaa",
	syntaxVariable: "#aaaaaa",
	syntaxString: "#aaaaaa",
	syntaxNumber: "#aaaaaa",
	syntaxType: "#aaaaaa",
	syntaxOperator: "#aaaaaa",
	syntaxPunctuation: "#aaaaaa",
	thinkingOff: "#aaaaaa",
	thinkingMinimal: "#aaaaaa",
	thinkingLow: "#aaaaaa",
	thinkingMedium: "#aaaaaa",
	thinkingHigh: "#aaaaaa",
	thinkingXhigh: "#aaaaaa",
	bashMode: "#aaaaaa",
};

export const RENDERER_THEME_BACKGROUND: Record<Exclude<ThemeBg, "searchMatchBg">, string> = {
	selectedBg: "#333333",
	userMessageBg: "#333333",
	customMessageBg: "#333333",
	toolPendingBg: "#333333",
	toolSuccessBg: "#333333",
	toolErrorBg: "#333333",
};

export const RENDER_KEY_HINTS: KeybindingHints = {
	keyText: (keybinding) => (keybinding === "app.tools.expand" ? "ctrl+o" : ""),
	keyHint: (keybinding, description) => `${RENDER_KEY_HINTS.keyText(keybinding)} ${description}`,
};

export function rendererTheme() {
	return new Theme(RENDERER_THEME_FOREGROUND, RENDERER_THEME_BACKGROUND, "truecolor");
}
