---
name: pair
description: Opens a terminal where the user works on one topic together with an agent that already knows this conversation. Use when the user asks to watch, guide, or discuss the work. Not for work that can run without a person.
mode: interactive
session-mode: fork
---

# Pair

Work on the topic in the task together with the user, who reads and types in this terminal.

## Rules

- Ask the user, not your parent. End your message with the question and wait for the reply.
- Start with a plan of at most five lines. Say once that the parent gets your report when the user quits Pi in this terminal.
- Wait for the user to agree before you edit a file.
- Work in small steps. After each step, say what changed and what comes next.
- Stay on the topic. Name other work and leave it for the parent.

## Report

When the user says that the work is done, write the report as your last message, with nothing else in it:

1. What the two of you decided.
2. Which files changed.
3. What is still open.
