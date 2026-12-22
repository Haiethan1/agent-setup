# agent-setup

One copy of the user-level Claude Code and Antigravity setup, for every machine.

    bash install.sh

- `claude/`: global instructions, hooks and own skills (Claude only: they rely on Claude tools, memory or merge rights).
- Shared skills live in `~/.agents/skills` (not in this repo). Antigravity reads them there; the installer links them into Claude.
- `agy/AGENTS.md` holds the worker rules Antigravity follows everywhere; the installer includes it from `~/.gemini/config/AGENTS.md`. Of `claude/skills`, only `pr-reply` and `shape-repo` are linked for Antigravity; `ship-issue`, `review-pr` and `handoff` need Claude tools.
- Machine-specific lines (OS, shell) stay in `~/.claude/CLAUDE.md` and `~/.gemini/config/AGENTS.md`, written once by the installer.
- Not here: `settings.json`, memory, credentials.

## Review requests

List your clones in `~/.config/agent-queue.json`, then run `install.sh` (macOS; needs a Herdr space named after each repo):

    {"repos": {"ValorantApp": "/path/to/ValorantApp"}}

- `queue review ValorantApp#123` reviews that commit in its own tab with Remote Control. After a push, ask again. Nothing is posted until you approve it, on your own PRs too.
- From the phone: Claude app, Code tab, this Mac, the repo's folder, "review #123".
- `queue drafts` shows drafts for other people's PRs; `queue post ValorantApp#123` posts one after you confirm. In the review session, typing `draft` shows it.

Whatever the installer replaces is moved to `~/.claude/agent-setup-backup/`, never deleted. Nothing prunes that folder: delete it once you have checked the result. Run the script again after adding a skill.
