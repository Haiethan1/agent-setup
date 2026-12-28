---
name: herdr-core
description: "Use herdr-core (its CLI is hc) to run Gemini workers visibly/interactively (via agy-tab.sh), talk to or coordinate other agents, run background tasks, servers or long-running commands, read or control terminals, work on another machine, or arrange Herdr windows/mods/layouts. Prefer it over shell '&', nohup or tmux; use the antigravity skill for normal delegation instead of Claude subagents in hc (the exception is one Claude session per issue when orchestrating multiple issues)."
---

This skill is for herdr-core, whose command is `hc`. It is not `herdr`,
the older terminal multiplexer: that has its own `herdr` command and skill.
Use `hc` here, never `herdr`.

If `$HC_TERMINAL_ID` is set, you're running inside herdr-core: use hc.
If not, ask the user once this session whether to use hc for this work.

Before using hc, run `hc --skill` and follow it.
For the Herdr window (spaces, tabs, layouts, mods, what's shown),
run `herdr-app --skill`.