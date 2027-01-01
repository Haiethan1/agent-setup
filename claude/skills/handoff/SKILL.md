---
name: handoff
description: Wrap up a work session so the user (and the next Claude session) can pick it back up later - gather the real state (PRs, CI, branches, worktrees, background jobs, open questions), update project memory, and print a short "done / waiting on you / next" summary. Use when the user says they're stopping, going to work or to sleep, asks for a summary to resume from, or types /handoff. Also use at the start of a session when the user says "pick up where we left off" (resume mode).
---

# Handoff

Queue workers told "Hand off now" use `ship-issue`'s "Queue checkpoint (handoff)" instead of this skill.

The user often stops mid-task (work, sleep) and resumes in a fresh session. This skill makes that cheap.
Two modes: **wrap up** (default) and **resume** (when the user asks to pick up where they left off).

## Wrap up

### 1. Gather the real state (one script, in parallel, read-only)
Don't summarize from memory of the conversation alone; check what's actually true now.
- `git status --short`, current branch, `git worktree list`, unpushed commits (`git log @{u}..` where an upstream exists).
- Open PRs by the user or this session: `gh pr list --author @me --json number,title,headRefName,url,statusCheckRollup,reviewDecision`
  Run it again with `--author app/sw-factory-worker` for PRs that queue workers opened as the GitHub App.
  (skip if no GitHub remote or `gh` isn't authed). Note CI state per PR.
- Issues created or edited this session, and anything labelled `needs-owner` if the repo uses it.
- Still-running work: REPL `running()`, background shell tasks, agy/hc jobs. Either finish them, or list them as
  "still running" with where their output will land.
- Terminals this session started (`hc ls --all`, parent is `$HC_TERMINAL_ID`): once their results are recorded,
  `hc kill <t>; hc rm <t>`. List other sessions' idle agents for the user; don't close them.
- Uncommitted or uncommitted-and-unpushed work in any worktree. **Don't commit or push just to tidy up** unless the
  user asks: list it instead.

### 2. Update project memory
Follow the memory rules in the system prompt. Prefer updating the existing project-status memory over adding a
new file. Record: what's done (with PR/issue numbers and SHAs), what's waiting on the user, next steps in order,
decisions made, and non-obvious lessons from this session. Use absolute dates. Don't copy what git/PRs already
record verbatim: point at them. Remove or correct anything in memory that this session proved wrong.

### 3. Print the summary
Short, scannable, in this shape (omit empty sections):

```
## Where we left off (<YYYY-MM-DD>)
**Done:** bullets, with links/numbers.
**Waiting on you:** numbered, each one concrete (what to click/run/decide), with dates if any.
**Still running / half-finished:** jobs, uncommitted work, temp worktrees, with paths.
**Next:** numbered, label who does each (you / Claude / agy).
```
End with one line on how to resume, e.g. "Start the next session with: pick up <topic>".

### Rules
- Never write handoff notes into the repo (some repos are public). Memory and the chat summary only.
- Don't include secrets, host IPs, or private values in the summary; refer to the local file that holds them.
- Keep it under ~40 lines. The user reads this on the way out the door.

## Resume
1. Read the project memory (the status memory first) and verify it against reality: re-run the step 1 checks,
   because PRs may have merged, CI may have finished, and the user may have done their items.
2. Report in a few lines: what changed since the handoff, and what's still waiting on the user.
3. Propose the next step (labelled you / Claude / agy) and start on Claude's part unless it needs a decision.
