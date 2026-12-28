#!/usr/bin/env bash
# Links this repo (and ~/.agents/skills) into the Claude and Antigravity config folders. Safe to re-run.
set -eu
repo="$(cd "$(dirname "$0")" && pwd)"
backup=
case "$(uname -s)" in
  MINGW*|MSYS*) win=1; repo_md="$(cygpath -m "$repo")"; machine="Windows 11. Bash (Git Bash) and PowerShell both available." ;;
  *) win=; repo_md="$repo"; machine="macOS on Apple silicon. Shell is zsh; /bin/bash is 3.2." ;;
esac

# With a live copy (scripts/update.js), only it may be installed: anything else would point the links back at a checkout.
live="$HOME/.claude/queue/live/current"
if [ -L "$live" ] && [ "$repo" != "$live" ]; then
  echo "Not installed: this Mac runs the live copy. Update it with scripts/update.js (docs/queue.md, \"Live copy\"), or run $live/install.sh." >&2
  exit 1
fi

links="$HOME/.claude/agent-setup-links"
mkdir -p "$HOME/.claude"

record_link() {
  tmp="$(mktemp "$HOME/.claude/agent-setup-links.XXXXXX")"
  if [ -f "$links" ]; then
    awk -F '\t' -v path="$2" '$1 != path { print }' "$links" > "$tmp"
  fi
  printf '%s\t%s\n' "$2" "$1" >> "$tmp"
  mv -f "$tmp" "$links"
}

keep() { # move what is at $1 into the backup folder, under the name $2
  if [ -z "$backup" ]; then
    mkdir -p "$HOME/.claude/agent-setup-backup"
    backup="$(mktemp -d "$HOME/.claude/agent-setup-backup/$(date +%Y%m%d-%H%M%S).XXXXXX")"
  fi
  mv "$1" "$backup/$2"
}

link() { # link <real dir> <path> <backup name>
  [ "$2" -ef "$1" ] && return 0
  if [ -e "$2" ] || [ -L "$2" ]; then keep "$2" "$3"; fi
  if [ -n "$win" ]; then # junction: needs no admin rights
    MSYS_NO_PATHCONV=1 cmd /c mklink /J "$(cygpath -w "$2")" "$(cygpath -w "$1")" >/dev/null
  else
    ln -s "$1" "$2"
  fi
  record_link "$1" "$2"
}

mkdir -p "$HOME/.claude/skills" "$HOME/.gemini/config/skills"
link "$repo/claude/hooks" "$HOME/.claude/hooks" hooks
for d in "$repo"/claude/skills/*; do link "$d" "$HOME/.claude/skills/${d##*/}" "claude-${d##*/}"; done
if [ -z "$win" ]; then
  mkdir -p "$HOME/.local/bin"
  link "$repo/claude/queue/queue.js" "$HOME/.local/bin/queue" queue
fi
for s in pr-reply shape-repo; do link "$repo/claude/skills/$s" "$HOME/.gemini/config/skills/$s" "gemini-$s"; done  # skills agy can follow; ship-issue/handoff drive Claude tools
for d in "$HOME"/.agents/skills/*; do
  [ -f "$d/SKILL.md" ] || continue
  link "$d" "$HOME/.claude/skills/${d##*/}" "claude-${d##*/}"
  link "$d" "$HOME/.gemini/config/skills/${d##*/}" "gemini-${d##*/}"
done

md="$HOME/.claude/CLAUDE.md"
if ! grep -qsF "@$repo_md/claude/CLAUDE.md" "$md"; then
  if [ -e "$md" ] || [ -L "$md" ]; then keep "$md" CLAUDE.md; fi
  if [ -e "$HOME/.claude/RTK.md" ] || [ -L "$HOME/.claude/RTK.md" ]; then keep "$HOME/.claude/RTK.md" RTK.md; fi
  printf '@%s/claude/CLAUDE.md\n\n## This machine\n- %s\n' "$repo_md" "$machine" > "$md"
fi

agy="$HOME/.gemini/config/AGENTS.md"
[ -e "$agy" ] || printf '# This machine\n\n- %s\n' "$machine" > "$agy"
grep -qsF "$repo_md/agy/AGENTS.md" "$agy" || printf '\n@[Worker rules](%s/agy/AGENTS.md)\n' "$repo_md" >> "$agy"

# The queue's timer (every 5 minutes) and web page (port 47620). The timer starts nothing until you run "queue start"; it does watch running workers.
if [ "$(uname -s)" = Darwin ]; then
  plist="$HOME/Library/LaunchAgents/com.agent-setup.queue.plist"
  ui_plist="$HOME/Library/LaunchAgents/com.agent-setup.queue-ui.plist"
  node="$(command -v node || true)"
  xml() { printf '%s' "$1" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g'; }
  if [ -n "$node" ]; then
    mkdir -p "$HOME/Library/LaunchAgents" "$HOME/.claude/queue"
    cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.agent-setup.queue</string>
  <key>ProgramArguments</key><array><string>$(xml "$node")</string><string>$(xml "$HOME/.local/bin/queue")</string><string>tick</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$(xml "$PATH")</string><key>LANG</key><string>en_US.UTF-8</string></dict>
  <key>StartInterval</key><integer>300</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>$(xml "$HOME/.claude/queue/tick.err")</string>
</dict></plist>
EOF
    echo "Queue timer: it loads at your next login, or now with: launchctl bootstrap gui/$(id -u) \"$plist\""
    cat > "$ui_plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.agent-setup.queue-ui</string>
  <key>ProgramArguments</key><array><string>$(xml "$node")</string><string>$(xml "$repo/claude/queue/ui.js")</string><string>--lan</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$(xml "$PATH")</string><key>LANG</key><string>en_US.UTF-8</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>$(xml "$HOME/.claude/queue/ui.err")</string>
</dict></plist>
EOF
    echo "Queue web page: it loads at your next login, or now with: launchctl bootstrap gui/$(id -u) \"$ui_plist\""
  fi
fi

# Codex's permission profiles for worker runs, once Codex is set up.
if [ "$(uname -s)" = Darwin ] && [ -d "$HOME/.codex" ]; then
  for m in read write; do link "$repo/codex/worker-$m.config.toml" "$HOME/.codex/worker-$m.config.toml" "codex-worker-$m.config.toml"; done
fi

# The herdr popup mod (agent board), and the layout that shows it. The layout is copied, not linked: herdr may rewrite it.
if [ -d "$HOME/.config/herdr-app" ]; then
  mkdir -p "$HOME/.config/herdr-app/mods" "$HOME/.config/herdr-app/layouts"
  link "$repo/herdr/mods/agent-board" "$HOME/.config/herdr-app/mods/agent-board" herdr-agent-board
  [ -e "$HOME/.config/herdr-app/layouts/cozy.json" ] || cp "$repo/herdr/layouts/cozy.json" "$HOME/.config/herdr-app/layouts/cozy.json"
fi

# Only prune links whose exact recorded target belongs to an available source tree.
if [ -f "$links" ]; then
  tmp="$(mktemp "$HOME/.claude/agent-setup-links.XXXXXX")"
  tab="$(printf '\t')"
  while IFS="$tab" read -r path target || [ -n "$path" ]; do
    [ -n "$path" ] && [ -n "$target" ] || continue
    if [ ! -L "$path" ] || [ "$(readlink "$path")" != "$target" ]; then continue; fi
    prune=
    case "$target" in
      "$repo"/*) [ -d "$repo/claude/skills" ] && prune=1 ;;
      "$HOME/.agents/skills/"*) [ -d "$HOME/.agents/skills" ] && prune=1 ;;
    esac
    if [ -n "$prune" ] && [ ! -e "$target" ]; then
      rm "$path"
    else
      printf '%s\t%s\n' "$path" "$target" >> "$tmp"
    fi
  done < "$links"
  mv -f "$tmp" "$links"
fi
for path in "$HOME"/.claude/skills/* "$HOME"/.gemini/config/skills/*; do
  [ -L "$path" ] && [ ! -e "$path" ] || continue
  echo "Left dangling link alone: $path"
done
if [ -d "$backup" ]; then echo "Replaced files are in $backup"; fi

# Hooks check: keep this last so it is not missed. check-registered.test.js runs from this line to the end.
if ! node "$repo/claude/hooks/check-registered.js"; then
  cat >&2 <<EOF

!!!!!!!!!!  WARNING: HOOKS ARE NOT SET UP  !!!!!!!!!!
The hook files are linked, but Claude Code only runs hooks listed in ~/.claude/settings.json.
Until the merge gate is listed there, direct merges and pushes to main are NOT blocked.
Add the entries in this file to it (keep the hooks it already has), then run install.sh again:
  $repo/claude/settings.hooks.json
EOF
  exit 1
fi
echo "OK"
