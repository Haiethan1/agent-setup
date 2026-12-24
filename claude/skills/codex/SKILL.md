---
name: codex
description: Delegate scoped read or write engineering tasks to OpenAI Codex CLI (0.180.0) through the sandboxed wrapper script.
---

# Codex delegation

Use Codex via `scripts/codex-run.js` for bounded implementation, refactoring, test-writing, or code-review jobs where an isolated second model helps.

- **Research goes to Gemini** (`antigravity` skill), not Codex (Codex has no network access).
- **Never use raw `codex exec`**: always call the wrapper so sandbox checks, clean env, MCP disablement, quota check, and timeouts apply.
- **Codex cannot commit or use the network.** Claude reviews the diff, commits, and pushes.
- Use Terra for almost all work. For advice on a plan or hard decision, or reviews touching auth, secrets, permissions, deletion, or CI, select Sol with `CODEX_MODEL=gpt-6.2-sol`.
- A `write` job can also write `/private/tmp` and `$TMPDIR`, other sessions' scratch files included.

## How to call

Run from inside a git worktree (use a dedicated git worktree for `write` jobs):

```bash
~/.claude/skills/codex/scripts/codex-run.js read  "<prompt>"
~/.claude/skills/codex/scripts/codex-run.js write "<prompt>"
~/.claude/skills/codex/scripts/codex-run.js quota [--json]
```

Env settings:

| Variable          | Default       | Meaning                                |
| ----------------- | ------------- | -------------------------------------- |
| `CODEX_MODEL`     | `gpt-6.1-terra` | Model id passed to `-m`              |
| `CODEX_EFFORT`    | `medium`      | Reasoning effort passed to `--effort`  |
| `CODEX_TIMEOUT`   | `600`         | Timeout in seconds                     |
| `CODEX_MIN_QUOTA` | `3`           | Refuse to run below this % remaining   |

## Exit codes

| Code | Meaning                                            |
| ---- | -------------------------------------------------- |
| `0`  | OK (last agent message on stdout; stats on stderr) |
| `1`  | Codex error, timeout, or missing/empty answer      |
| `2`  | Usage error or not inside a git worktree           |
| `4`  | Quota low (below `CODEX_MIN_QUOTA`%)               |
| `5`  | Refused for safety (config, sandbox, MCP, symlink) |

## Prompt rules

- Make prompts self-contained with goal, paths, constraints, and expected output.
- Name any skill the brief needs (Codex has no conversation context).
- The wrapper prepends `agy/AGENTS.md` (and the worktree's `AGENTS.md` when invoked from CLI).
- From a linked worktree Codex can still read the main checkout, `.env` files included: don't use it where those hold real secrets.
- Check `git diff --stat` and run/verify tests yourself before committing.
