---
name: limits
description: Show how much of the Claude, Codex and Gemini usage limits is used and when each resets. Use when the user asks about usage, quota, limits or credits left, or types /limits.
---

# Usage limits

Run this and show its output as a short table. Don't add estimates of your own.

```bash
node ~/.claude/skills/limits/scripts/limits.js
```

Claude's figures are the last ones a session on this machine saved, so say so if the script marks them as old.
After a usage reset, Claude can show the figure from before it until that window's reset time.
