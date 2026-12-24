# Agent board (herdr popup mod)

Lists running agents and shows usage limits for Claude, Gemini and Codex. `install.sh` links this folder to
`~/.config/herdr-app/mods/agent-board` (macOS only). `gpui-kit.d.ts` is rewritten by gpui-shell, so it is ignored.
The code is the mod as it ran when it moved here. `limits.cjs` and the "Today" line also read the AI dashboard's data.

## The Codex row

All in `main.js`:

| Step | Where |
| --- | --- |
| Run the command | `fetchCodex`: `node ~/.claude/skills/codex/scripts/codex-run.js quota --json` (`~` is `home()`) |
| Parse | `parseCodexOutput` |
| Draw | `renderQuotaSection` calls `renderProviderRow(t, onRight, "Codex", this.codex)`, and adds "Codex checked … ago" |

- It is fetched **only by the refresh button** (`refreshNow`). The one-minute timer does not fetch it.
- There is no row until the first successful fetch, and a failed fetch removes it. There is no placeholder text.
- `renderQuotaSection` is drawn only when Claude, Gemini or Codex has data (see `render`).
- Each row has a "5 hours" and a "week" bar with percent **left**. A missing window drops its bar.

## Output of `codex-run.js quota --json`

```json
{
  "windows": [
    { "name": "primary", "label": "5-hour", "usedPercent": 4, "remaining": 96,
      "windowDurationMins": 300, "resetsAt": 1798138137 },
    { "name": "secondary", "label": "weekly", "usedPercent": 1, "remaining": 99,
      "windowDurationMins": 10080, "resetsAt": 1798724937 }
  ],
  "rateLimits": { "…": "Codex's raw reply; the popup ignores it" }
}
```

- Pick windows by `windowDurationMins` (300 = 5 hours, 10080 = week), not by name or position. Either may be missing.
- `remaining` is percent left (0 to 100). `resetsAt` is Unix time in **seconds**. It may be `null` or `0`: show no reset time for either.
- On failure: exit code 1, `error: could not read quota: …` on stderr, nothing on stdout. It gives up after 20 seconds.
- It needs `node`, `HOME`, and Codex installed at `~/.local/bin/codex` and signed in.

## Porting to the Windows popup (not tested)

Codex quota is per account, so any machine signed in to the same account gives the same numbers. Over the SSH
session the Windows popup already uses for usage, run this on such a machine (`<host>` is its SSH name):

```
ssh <host> 'node "$HOME/.claude/skills/codex/scripts/codex-run.js" quota --json'
```

- `$HOME` must expand on the remote machine. When spawning `ssh` with an argument list, pass the whole remote
  command as one argument, without the outer single quotes (`cmd.exe` does not treat them as quotes).
- A non-interactive SSH shell may not have `node` on `PATH`. Check with `ssh <host> 'command -v node'`;
  if it prints nothing, use node's full path in the command.
- Parse stdout like `parseCodexOutput`. On a non-zero exit or bad JSON, hide the row.
- A call can take 20 seconds: run it in the background and only on refresh.
- Do not copy `~/.codex` or any sign-in file to the Windows machine. Only the JSON crosses the SSH session.
