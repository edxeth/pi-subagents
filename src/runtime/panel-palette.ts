import { type Color, mixColors, visibleWidth } from "@earendil-works/pi-tui";
import type { WidgetThemeLike } from "../types.ts";
import { cutToCells } from "./cell-fit.ts";
import { PANEL_TOGGLE_MARKS, type PanelName } from "./panel-collapse.ts";

// WARNING: DESIGN.md (Colors): the Pi theme token behind each tone; each panel's accent starts from its own token, and an indexed theme draws these tokens as they are. SAFETY comments of the widgets refer to this list.
function toneTokens(panel: PanelName) {
	return {
		accent: { jobs: "mdHeading", agents: "borderAccent" }[panel],
		text: "text",
		secondary: "muted",
		agentType: "accent",
	} satisfies Record<Tone, string>;
}

// WARNING: DESIGN.md (Colors): the heading tint mixes this background token toward the panel accent.
const TINT_BASE = "toolPendingBg";

const ACCENT_TOWARD_TEXT = { dark: 0.24, light: 0.56 } as const;

const TINT_TOWARD_ACCENT = 0.07;

const SECONDARY_TOWARD_TEXT = 0.48;

const AGENT_TYPE_TOWARD_TEXT = 0.23;

type Tone = "accent" | "text" | "secondary" | "agentType";

interface Span {
	text: string;
	tone: Tone;
	bold?: boolean;
}

type Paint = (tone: Tone, text: string, bold: boolean, tinted: boolean) => string;

type Tokens = ReturnType<typeof toneTokens>;

// WARNING: DESIGN.md (Colors): mixes only concrete colors; a theme with a palette index among them (the system theme of a terminal that reported no colors) keeps its tokens and the terminal's own background, as the index's color is unknown here.
function mixedPaint(theme: WidgetThemeLike, tokens: Tokens) {
	const { colors } = theme;
	const style = theme.style?.bind(theme);

	if (!colors || !style) return undefined;

	const [accent, text, muted, agentType, base] = [
		tokens.accent,
		tokens.text,
		tokens.secondary,
		tokens.agentType,
		TINT_BASE,
	].map((token) => colors[token]);

	if (!accent || !text || !muted || !agentType || !base) return undefined;

	if ([accent, text, muted, agentType, base].some((color) => color.kind === "indexed")) return undefined;
	const panelAccent = mixColors(accent, text, ACCENT_TOWARD_TEXT[theme.appearance === "light" ? "light" : "dark"]);
	const tint = mixColors(base, panelAccent, TINT_TOWARD_ACCENT);

	const fgs: Record<Tone, Color | "text"> = {
		accent: panelAccent,
		text: "text",
		secondary: mixColors(muted, text, SECONDARY_TOWARD_TEXT),
		agentType: mixColors(agentType, text, AGENT_TYPE_TOWARD_TEXT),
	};

	return ((tone, shown, bold, tinted) =>
		style(shown, { fg: fgs[tone], bg: tinted ? tint : undefined, bold })) satisfies Paint;
}

// WARNING: Pi's theme.bold goes through Chalk, which drops the weight when it sees no color support (FORCE_COLOR=0, no TTY) while theme.fg still colors; theme.style writes the weight itself, so bold still tells an awaited agent's type apart.
function tokenPaint(theme: WidgetThemeLike, tokens: Tokens) {
	const style = theme.style?.bind(theme);

	return ((tone, text, bold) => {
		if (style) return style(text, { fg: tokens[tone], bold });
		const colored = theme.fg(tokens[tone], text);

		return bold ? theme.bold(colored) : colored;
	}) satisfies Paint;
}

// WARNING: cuts plain text, then styles each span on its own, so a cut never leaves a color or the tint open past the line.
function fitSpans(spans: readonly Span[], cells: number) {
	const joined = spans.map((span) => span.text).join("");
	const cut = cutToCells(joined, cells);

	if (cut === joined) return spans;

	if (!cut.endsWith("…") || !joined.startsWith(cut.slice(0, -1))) {
		throw new Error(`panel heading cut ${JSON.stringify(joined)} to ${JSON.stringify(cut)}, not to a prefix and …`);
	}

	let kept = cut.length - 1;
	const fitted: Span[] = [];

	for (const span of spans) {
		if (kept >= span.text.length) {
			fitted.push(span);
			kept -= span.text.length;
			continue;
		}

		fitted.push({ ...span, text: `${span.text.slice(0, kept)}…` });

		break;
	}

	return fitted;
}

export type PanelPalette = ReturnType<typeof panelPalette>;

// WARNING: DESIGN.md (Colors, Components): the one place that colors the Jobs and Agents panels; rows keep the terminal background and only the heading is tinted.
export function panelPalette(theme: WidgetThemeLike, panel: PanelName) {
	const tokens = toneTokens(panel);
	const paint = mixedPaint(theme, tokens) ?? tokenPaint(theme, tokens);

	return {
		accent: (text: string, bold = false) => paint("accent", text, bold, false),
		text: (text: string, bold = false) => paint("text", text, bold, false),
		secondary: (text: string) => paint("secondary", text, false, false),
		// WARNING: DESIGN.md (Working rows): the type of an agent the parent waits on takes the panel accent in bold (only the Agents panel shows types), a background agent's a softer accent in regular weight; the weight tells them apart in a theme that gives the two colors alike.
		agentType: (text: string, awaited: boolean) => paint(awaited ? "accent" : "agentType", text, awaited, false),
		// WARNING: README (UI, Jobs widget): the heading tints from its glyph through its mark and keeps the whole mark, which widget-slot.ts finds by its text, at the end; a narrow width cuts the facts with …, and a width that cannot hold the mark and one cell cuts the joined line.
		heading(glyph: string, label: string, facts: readonly string[], collapsed: boolean, width: number) {
			const mark = collapsed ? PANEL_TOGGLE_MARKS.collapsed : PANEL_TOGGLE_MARKS.expanded;

			const head: Span[] = [
				{ text: glyph, tone: "accent", bold: true },
				{ text: " ", tone: "text" },
				{ text: label, tone: "accent", bold: true },
				...facts.flatMap((fact) => [
					{ text: " · ", tone: "secondary" } as const,
					{ text: fact, tone: "text" } as const,
				]),
			];

			const tail: Span[] = [
				{ text: " ", tone: "text" },
				{ text: mark, tone: "accent", bold: true },
			];

			const tailCells = visibleWidth(` ${mark}`);

			const line =
				tailCells < width ? [...fitSpans(head, width - tailCells), ...tail] : fitSpans([...head, ...tail], width);

			return line.map((span) => paint(span.tone, span.text, span.bold ?? false, true)).join("");
		},
	};
}
