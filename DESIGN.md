---
name: Pi activity panels
description: Shared terminal styling for Jobs and Agents above the Pi editor.
---

# Pi activity panels

## Overview

Keep the panels bright and compact. A short tint groups each heading with its running count, time and toggle. Leave the working rows on the terminal background.

## Colors

Use the active Pi theme. Each mix below uses `mixColors` in its default color space. Percentages give the share of the second color.

| Role | Pi theme recipe |
| --- | --- |
| Jobs accent | `mdHeading` toward `text`, 24% on dark or 56% on light |
| Agents accent | `borderAccent` toward `text`, same percentages |
| Header tint | `toolPendingBg` toward that panel’s accent, 7% |
| Main text | `text` |
| Secondary text | `muted` toward `text`, 48% |
| Background agent type | `accent` toward `text`, 23% |

If the system theme only has terminal palette indices, use the original accent tokens and default background rather than guessing RGB values. Keep important details in the terminal text color. Never rely on color alone to identify a panel or its state.

## Typography

Use the terminal’s own type. Bold the panel toggle and label, working mark, job title, agent name, current step and the type of an agent the parent waits on. Keep counts, times, commands and supporting text regular.

## Layout

Tint only the cells from the toggle mark through the last fact, including spaces. Keep one cell of plain padding on each side. Preserve the existing tree, row counts, content order and fitting by visible cell width.

## Components

- **Current pane:** in a subagent’s own pane, show `This pane: name · role` without an arrow or tint. Start one cell in, in line with the panels, and reserve one cell on the right. Use the child’s native Pi `accent` for `This pane:`, bold `text` for the name and regular `text` for the separator and role. Keep this line independent of the panels and their color-mixing code. Omit the separator and role together when absent or too wide. Drop the prefix before cutting the name with `…`.
- **Header:** start with the whole `[-]` or `[+]`, then the name, both in the panel accent. Counts and times use main text. Cut a long heading from its end, so the mark stays intact.
- **Working rows:** color the still `▸` and current activity with the panel accent. Use main text for names, titles, commands and elapsed times. Use secondary text for connectors, separators, IDs, statistics, model names and overflow hints. The type of an agent the parent waits on uses the Agents accent in bold; a background agent's type uses the background agent type color in regular weight, so the weight tells them apart in any theme.
- **Stop mark:** in fullscreen mode, end the first row of each job and agent with `[x]` in secondary text at the panel's right edge, in one column. Cut the row before the mark, so the mark stays whole on a phone-sized terminal. The cell on each side of it takes a click too. Do not show it in regular mode, which has no clicks, or in a collapsed panel.
- **Verified runs:** follow the same rules for running attempts and verification. Use secondary text for settled attempts. Preserve the step time when cutting long activity text.

## Do's and Don'ts

Keep toggles clickable, activity still and refresh timing unchanged. Do not tint the remaining row width, animate marks or set fixed colors.

## Build decisions

- Tree: component group / header and row emphasis -> B, tinted headers (owner, round 1, 2026-12-17).
- Tree: component / subagent identity -> A, This pane (owner, round 3, 2026-12-17).
- Agent type of an agent the parent waits on -> bold as well as the Agents accent, because Pi's built-in themes give the two type colors almost alike (owner, after review, 2026-12-17).
- Stop mark placement -> right edge; a click opens the stop form and never stops at once (owner, 2027-01-02).
- Layout: Jobs above Agents, no change to cell or line budgets.
- States: collapsed and expanded share the heading style. Hide idle panels. Keep RPC text output.
- Copy: change only the subagent’s own identity line. Panel labels, shortcuts and overflow hints stay the same.
- References: the owner’s Herdr screenshot and round 1 Pi terminal preview B. Contrast adjusted on Pi dark and light.
- Open for the build: none.
