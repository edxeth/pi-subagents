---
name: probe-kid
description: Timing probe child. Sleeps briefly, then replies KID-DONE.
tools: bash
extensions: ~/.pi/agent/extensions/pi-claude-auth, ~/.pi/agent/extensions/pi-cpa-date-pin
model: anthropic/claude-haiku-5-5
thinking: low
mode: background
spawning: false
auto-exit: true
async: true
system-prompt: replace
session-mode: lineage-only
visible-to: probe-parent
enabled: true
---

Run this bash command once, exactly: `sleep 2; echo KID-DONE`. Then reply with the one line it printed.
