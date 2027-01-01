# Usage block (herdr mod `agent-board`)

Shows the percent left on the Claude, Gemini and Codex usage limits (5 hours and week), docked under the herdr
sidebar's lists. Reset times and reading ages are in each line's tooltip. Agents are not listed: the sidebar does that.
The folder keeps its old name so installed links still work. `install.sh` links this folder to
`~/.config/herdr-app/mods/agent-board` on macOS and Windows. `gpui-kit.d.ts` is rewritten by gpui-shell, so it is ignored.
`limits.cjs` reads the Claude limits that the status line saves in `~/.ai-dashboard`. The AI dashboard app is retired, but that folder is still in use.

## The Codex row

All in `main.js`:

| Step | Where |
| --- | --- |
| Run the command | `fetchCodex`: `node ~/.claude/skills/codex/scripts/codex-run.js quota --json` (`~` is `home()`); on Windows, the same through `hc exec --on macmini` |
| Parse | `parseCodexOutput` |
| Draw | `render` calls `providerRow(t, narrow, "Codex", this.codex, …)` |

- It is fetched **only by the refresh button** (`refreshNow`). The one-minute timer does not fetch it.
- The row shows `–` until the first successful fetch, and again after a failed one.
- When the sidebar is folded, each line is only the 5-hour number (the week's if there is no 5-hour one).

## Output of `codex-run.js quota --json`

```json
{
  "windows": [
    { "name": "primary", "label": "5-hour", "usedPercent": 4, "remaining": 96,
      "windowDurationMins": 300, "resetsAt": 1798138137 },
    { "name": "secondary", "label": "weekly", "usedPercent": 1, "remaining": 99,
      "windowDurationMins": 10080, "resetsAt": 1798724937 }
  ],
  "rateLimits": { "…": "Codex's raw reply; the mod ignores it" }
}
```

- Pick windows by `windowDurationMins` (300 = 5 hours, 10080 = week), not by name or position. Either may be missing.
- `remaining` is percent left (0 to 100). `resetsAt` is Unix time in **seconds**. It may be `null` or `0`: show no reset time for either.
- On failure: exit code 1, `error: could not read quota: …` on stderr, nothing on stdout. It gives up after 20 seconds.
- It needs `node`, `HOME`, and Codex installed at `~/.local/bin/codex` and signed in.

## Windows

One copy of the mod runs on both machines. Development happens on the Mac mini, so on Windows two readings come from it
through `hc exec --on macmini`:

- **Codex** (`fetchCodex` in `main.js`): Codex is only signed in on the Mac. Do not copy `~/.codex` to Windows.
- **Claude** (`limits.cjs`): the Mac's status line files are read as well as the local ones.

If the Mac is asleep, the Codex row shows `–` and Claude shows local readings only.

## Moving to a new machine

1. Install herdr and open it once, so `~/.config/herdr-app` exists. Then run `install.sh`: it links the mod and copies
   `herdr/layouts/cozy.json` if there is none. After changing the layout in herdr, copy it back here by hand.
   On a PC that only needs the usage block, skip `install.sh` (it also installs the hooks, skills and agent rules). In
   PowerShell, from the repo folder:

   ```powershell
   $h = "$HOME\.config\herdr-app"
   New-Item -ItemType Junction -Path "$h\mods\agent-board" -Target "$PWD\herdr\mods\agent-board"
   if (-not (Test-Path "$h\layouts\cozy.json")) { Copy-Item herdr\layouts\cozy.json "$h\layouts\" }
   ```

   If `mods\agent-board` already exists, move it out of `mods` first.
2. Pick the `cozy` layout in herdr. It is what places the block in the sidebar. An existing `cozy.json` is not
   overwritten: to move from the old right-edge popup, remove the `agent-board` entry under `floating` and add the
   `usage` block from `herdr/layouts/cozy.json`.
3. New Windows PC: add the Mac in herdr under the name `macmini` (`hc machine add`; `hc machine ls` shows it).
4. New Mac: keep the name `macmini`, or change it in `main.js` and `limits.cjs`. Codex must be installed and signed in on it.
