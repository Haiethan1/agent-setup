# Agent instructions

## What this repo is
This repo contains a Node.js command-line queue for agent work.
It also contains agent instructions, skills, hooks, and an installer.
The installed checkout is live until the first live-copy update; work in a separate git worktree.

## Commands
- Setup: `bash install.sh`. This changes the installed setup; do not run it on a live system.
- Run one test: `node claude/queue/queue.test.js`. Test files are plain Node scripts: `node <file>.test.js`.
- Verify: `node scripts/test.js`. It runs every test file; exit code 0 means pass.
  When you add or remove a test file, update `scripts/test-files.txt`.

## Where things are
- `claude/queue/`: queue, worker, review, merge, and UI code and tests.
- `claude/hooks/` and `claude/skills/`: hooks, skills, and their tests.
- `codex/`: worker permission profiles. `agy/`: shared worker rules.
- `install.sh`: installer. `docs/`: queue guide and roadmap format.
- `herdr/`: agent board and layout. `knowledge/`: cross-repo lessons.

## Branches, commits, and PRs
- Branch: `<issue>-<short-slug>`, or just `<short-slug>` when there is no issue.
- Use a short, descriptive commit message and PR title.
- Target `main`. Put `Closes #<issue>` in the PR body when there is an issue.
- Do not commit or push unless the task authorizes it.

## Merging
Only the owner may merge this repo's PRs. Never use `--admin` or force push.
The owner must personally review changes to sandbox, worker and merge rules,
tokens, review rules, hooks, the installer, and the updater.

## Hard stops
- Do not open, print, commit, or share secrets or credentials.
- Do not touch production, real user data, or live state folders.
- Do not run the installer, queue workers, or live queue commands against the live setup.
- Stop and ask the owner if the task requires any of these actions.

## Writing tests
- Add tests for changed behavior and failure cases using plain Node scripts.
- Use temporary `HOME` and `USERPROFILE` directories; never write real queue state.
- Keep tests isolated from live services and data. Do not weaken existing tests.
