---
name: antigravity
description: Delegate work to Google Antigravity agents (agy CLI, Gemini models only) using the user's Google AI Pro quota instead of Claude usage. Use whenever you would otherwise spawn a Sonnet/Haiku subagent or do bulk, mechanical, or exploratory work - codebase exploration, summarizing files/logs/docs, research questions, boilerplate or test generation, first-draft implementations, second opinions on a plan or diff.
---

# Antigravity delegation

Google AI Pro (Verizon trial) has quota separate from Claude's. Treat an `agy` agent as a drop-in
for a Sonnet-class subagent: capable, fast, but verify its output before relying on it.
**Both quotas are limited**: spend each deliberately (see "Usage limits").

For interactive Herdr tabs (`agy-tab.sh`) or Windows notes, read [hc-and-windows.md](hc-and-windows.md).

## How to call it

**Never start raw `agy` for a task** (nor through an `hc` template such as `gemini`): only these scripts give it
the limited GitHub login (`~/.config/gh-worker`, see `docs/queue.md`; without it they exit 6), enforce the model
policy, and check quota. In Gemini runs `gh` and `git push` reach only what that token covers. It stops mistakes,
not a run that looks for your normal login: keep "never merge" in the brief.

Run from the directory the agent should work in:

```bash
~/.claude/skills/antigravity/scripts/agy-hc.sh read  "<prompt>"   # should not edit (<= 10 min)
~/.claude/skills/antigravity/scripts/agy-hc.sh write "<prompt>"   # may edit files (<= 10 min)
~/.claude/skills/antigravity/scripts/agy-hc.sh quota              # remaining Gemini quota
```

- **Up to 10 minutes:** use `agy-hc.sh` (runs `agy-run.sh` through `hc exec`, capped at 600s). In a queue worker (`QUEUE_WORKER` set), `agy-hc.sh` automatically runs `agy-run.sh` directly.
- **Longer:** run `agy-run.sh` via `hc run --bg` with `AGY_TIMEOUT` (must include a unit, e.g. `1800s`, not `1800`; `hc` does not pass your env on), then `hc wait`, `hc read`, `hc rm`.
  A queue worker has no `hc`: it runs `agy-run.sh` itself in the background, with `AGY_TIMEOUT` set.

  ```bash
  hc run --bg --name g-build --cwd <dir> /usr/bin/env AGY_TIMEOUT=1800s CLAUDE_CODE_SESSION_ID="$CLAUDE_CODE_SESSION_ID" bash ~/.claude/skills/antigravity/scripts/agy-run.sh write "<prompt>"
  ```

- `read` is plan mode plus sandbox and may run any shell command: it should not edit, but verify `git status` afterwards.
- Output is JSON: `status`, `response`, `usage`, and `denied_actions` (if any).
- Env overrides: `AGY_MODEL`, `AGY_TIMEOUT` (default 600s), `AGY_FORMAT=text`,
  `AGY_ALLOW_OTHER_GEMINI=1` (when Helium is unavailable), `AGY_MIN_QUOTA` (default 3), `AGY_WARN_QUOTA` (default 25).
- Exit codes: 0 ok, 1 agy error or empty/invalid response, 2 usage, 3 model id gone, 4 quota low/exhausted,
  5 model refused, 6 limited GitHub login missing.
- **Tracking jobs:** run each `agy-hc.sh` or queue worker job as its own Bash call with `run_in_background: true` (or a generous `timeout`), redirecting JSON
  to a scratchpad file (`... > "$S/job.json"`). Never background with a trailing `&` inside a script (you lose the
  completion notification). An empty file means still running (`pgrep agy` or `git status`). Wait for the notification;
  don't poll or sleep, then read the JSON and `git diff --stat` and review. Give parallel write jobs their own git worktree (`git worktree add <scratchpad>/wt-x -b <branch>`).
- **Timeouts:** jobs that build or run `dotnet test` can pass 10 minutes — use the "Longer" form with
  `AGY_TIMEOUT=1800s` (a queue worker has no `hc`: see above), tell the agent to run tests once at the end and never wait on background tasks, and limit parallel build/test jobs to 2–3.
  A "print timeout" exits 3 and looks like a model error but isn't: check the worktree, then resume with `--conversation <id>` and a longer timeout.
- `--conversation <id>` (from JSON output) continues a prior agy conversation cheaply.

## Model policy: Helium only

**Use only Google's own models via agy.** agy also serves Claude, GPT and GPT-OSS models: never use them, even when Gemini
quota is low (the wrapper exits 5, even with the override).

| Use                               | Model id (as of 2026-12-21, re-check with `agy models`) |
| --------------------------------- | ------------------------------------------------------- |
| Default (most delegation)         | `gemini-helium-medium`                                |
| Harder reasoning / larger changes | `gemini-helium-high`                                  |
| Hardest tasks only (most quota)   | `gemini-helium-xhigh`                                 |
| Trivial / bulk / speed            | `gemini-helium-low`                                   |

Use Helium only (the owner's choice, 2026-12-21). If Helium is unavailable, set `AGY_ALLOW_OTHER_GEMINI=1` to allow other Google models.
New Google model names may not contain "gemini": the override covers them, and the wrapper still blocks known third-party names.

**Telemetry** (Grafana): settings live in `~/.config/agy-otel.env`, loaded by `agy-run.sh` and `agy-tab.sh`.

**Trial ends 2027-05-22.** On/after that date or on exit **3** (`AGY_MODEL_ERROR`), run `agy models`, pick the closest
**Google** equivalent, retry with `AGY_MODEL=<id>`, update this table and the wrapper default, and tell the user.
If you can't confirm a new model name is Google's, ask the user.

## Usage limits (both sides)

**Gemini (agy) side.** `agy usage` reports a **5-hour** and a **weekly** window as % remaining plus reset time.

- Wrapper checks quota before each run (~2s): refuses below `AGY_MIN_QUOTA`% (exit 4, `AGY_QUOTA_LOW`), warns below `AGY_WARN_QUOTA`% (`AGY_QUOTA_WARN`).
- Spend-cap or weekly errors exit 4 (`AGY_QUOTA_EXHAUSTED`). agy itself retries short per-minute rate limits (up to ~4 min), so give a quiet run time.
  Run `agy-hc.sh quota` before a large fan-out or a big write task and scale the plan to what's left.
- Don't use `/swarm` or multi-agent features inside agy. Prefer `low`/`medium`; save `high`/`xhigh` for harder tasks.

**Claude side.** Everything agy returns enters this context: ask for concise, structured results (`file:line` findings,
short summaries, diff stats). For write tasks, check `git diff --stat` first, then only the hunks that matter.
Don't re-do delegated work "to be sure" — spot-check instead.
Claude can't read its own remaining usage: if the user says it is tight, lean harder on delegation and keep turns short.

**When the Gemini quota runs out (exit 4):** don't quietly move the work to Claude. Tell the user which window ran out and
when it resets, and ask whether to wait, do it with Claude now, or shrink the task (tiny tasks cheaper inline excepted).

**In a queue worker (`QUEUE_WORKER` set), don't ask:** keep what Gemini wrote and do the rest yourself. If the issue
is labelled `gemini-best` (and not `priority: high` or `urgent`) and Gemini is more than an hour from its reset,
follow "Queue checkpoint (handoff)" in `ship-issue`.

## Rules

- **Prompts must be self-contained:** goal, relevant paths, constraints, and concise output format.
- **`read` mode** for exploration/research/review; confirm `git status` is unchanged afterwards.
- **`write` mode** only on a clean tree or worktree; review the diff before reporting done. You own the result.
- **No secrets:** don't put secrets, credentials, or `.env` contents in prompts. Whatever agy reads goes to Google;
  agy can read any file in the workspace (prefer repos whose secrets live outside the tree);
  check for local secret files (`.env`, `App.config`/`appsettings*.json` with real values, `*.pfx`, key files) and
  tell the agent not to open them (key names only, never values).
- Keep for Claude: final judgment calls, subtle debugging, security-sensitive changes, and anything requested personally.
