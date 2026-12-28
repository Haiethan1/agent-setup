# agent-setup

One copy of the user-level Claude Code, Antigravity and Codex setup, for every machine.

    bash install.sh

- `claude/`: global instructions, hooks and own skills (Claude only: they rely on Claude tools, memory or merge rights).
- `claude/queue/`: CLI (`queue status|start|stop|pause|resume|take|set|merge`) that schedules approved issues into sandboxed Claude workers (macOS only) and performs the only allowed agent merge, using `~/.config/gh-worker`. See [docs/queue.md](docs/queue.md) for the full guide.
- Gemini runs started by the `antigravity` scripts get the limited GitHub login, so they need the [one-time setup](docs/queue.md#one-time-setup) on every machine, queue or not.
- Shared skills live in `~/.agents/skills` (not in this repo). Antigravity reads them there; the installer links them into Claude.
- `herdr/mods/agent-board/`: the herdr popup mod (agents and usage limits). The installer links it into `~/.config/herdr-app/mods/` on macOS and Windows. `herdr/layouts/cozy.json` is the layout that shows it, copied only if missing. See [its README](herdr/mods/agent-board/README.md).
- `claude/skills/codex`: Claude's way to hand work and second reviews to OpenAI Codex, sandboxed (`codex-run.js`). `codex/`: the two permission profiles it runs under; the installer links them into `~/.codex` (macOS, if Codex is set up). rtk for Codex is set up by hand: `rtk init -g --codex`, then copy `~/.codex/RTK.md` over its `@` line in `~/.codex/AGENTS.md` (Codex does not expand it), and trust the hook in `/hooks`. Don't add the `sandbox_mode` block rtk suggests: it switches the profiles off.
- `knowledge/`: lessons that cross repos, one per file, indexed in [knowledge/README.md](knowledge/README.md). `ship-issue` reads the index; agents propose entries by PR and the owner merges.
- `agy/AGENTS.md` holds the worker rules Antigravity follows everywhere (the Codex wrapper puts them in front of each brief); the installer includes it from `~/.gemini/config/AGENTS.md`. Of `claude/skills`, only `pr-reply` and `shape-repo` are linked for Antigravity; `ship-issue`, `review-pr` and `handoff` need Claude tools.
- Machine-specific lines (OS, shell) stay in `~/.claude/CLAUDE.md` and `~/.gemini/config/AGENTS.md`, written once by the installer.
- Not here: `settings.json`, memory, credentials. Hooks only run once `settings.json` lists them: add the entries from [claude/settings.hooks.json](claude/settings.hooks.json) to `~/.claude/settings.json` (if it already has a `hooks` block, add them to its `PreToolUse` list and keep what is there). The installer warns and exits with an error when it is missing.

**Until the first live-copy update, the checkout you installed from is the live setup.** `~/.claude/hooks`, the skills and `queue` link into it, and the queue timer runs it every 5 minutes. Keep it on `main` and make changes in a worktree (`git worktree add ../agent-setup-wt/<branch> -b <branch> origin/main`): switching its branch or saving a half-finished edit there changes your merge gate and queue at once.

Whatever the installer replaces is moved to `~/.claude/agent-setup-backup/`, never deleted. Nothing prunes that folder: delete it once you have checked the result. Run the script again after adding or removing a skill. Links made before link tracking was added are not tracked or pruned.
