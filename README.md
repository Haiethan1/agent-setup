# agent-setup

One copy of the user-level Claude Code and Antigravity setup, for every machine.

    bash install.sh

- `claude/`: global instructions, hooks and own skills (Claude only: they rely on Claude tools, memory or merge rights).
- `claude/queue/`: `queue status` prints which approved issues would run, in what order, and why the others would not; it starts nothing (`--comment` also updates its table on each active release issue; settings and state are `settings.json` and `state.json` in `~/.claude/queue/`). `queue start [<repo>#<number>]` fills the free worker slots once with those issues (2 by default, 3 at most, 1 for party-games): each gets a sibling worktree, an `hc` terminal and Claude with Remote Control, whose shell commands run sandboxed with the limited login (no SSH key, normal `gh` login or `hc`; macOS only). `queue stop|pause|resume|take|set` manage them; an issue started once is started again only by name. `queue merge <repo>#<number>`, the only way agents merge (ValorantApp and party-games); the `merge-gate` hook blocks direct merges. It needs the limited login in `~/.config/gh-worker` (a `github_pat_` token) and the repo's quick-check tools on `PATH` (`dotnet`, `pnpm`). Results and reasons go to `~/.claude/queue/queue.log`. The installer links it into `~/.local/bin` (macOS only so far: it is not set up or tested on Windows). See [docs/queue.md](docs/queue.md) for the full guide.
- Gemini runs started by the `antigravity` scripts get the limited GitHub login, so they need the [one-time setup](docs/queue.md#one-time-setup) on every machine, queue or not.
- Shared skills live in `~/.agents/skills` (not in this repo). Antigravity reads them there; the installer links them into Claude.
- `herdr/mods/agent-board/`: the herdr popup mod (agents and usage limits). The installer links it into `~/.config/herdr-app/mods/` (macOS only). See [its README](herdr/mods/agent-board/README.md).
- `knowledge/`: lessons that cross repos, one per file, indexed in [knowledge/README.md](knowledge/README.md). `ship-issue` reads the index; agents propose entries by PR and the owner merges.
- `agy/AGENTS.md` holds the worker rules Antigravity follows everywhere; the installer includes it from `~/.gemini/config/AGENTS.md`. Of `claude/skills`, only `pr-reply` and `shape-repo` are linked for Antigravity; `ship-issue`, `review-pr` and `handoff` need Claude tools.
- Machine-specific lines (OS, shell) stay in `~/.claude/CLAUDE.md` and `~/.gemini/config/AGENTS.md`, written once by the installer.
- Not here: `settings.json`, memory, credentials. Hooks only run once `settings.json` lists them: add the entries from [claude/settings.hooks.json](claude/settings.hooks.json) to `~/.claude/settings.json` (if it already has a `hooks` block, add them to its `PreToolUse` list and keep what is there). The installer warns when it is missing.

**The checkout you installed from is the live setup.** `~/.claude/hooks`, the skills and `queue` link into it, and the queue timer runs it every 5 minutes. Keep it on `main` and make changes in a worktree (`git worktree add ../agent-setup-wt/<branch> -b <branch> origin/main`): switching its branch or saving a half-finished edit there changes your merge gate and queue at once.

Whatever the installer replaces is moved to `~/.claude/agent-setup-backup/`, never deleted. Nothing prunes that folder: delete it once you have checked the result. Run the script again after adding a skill.
