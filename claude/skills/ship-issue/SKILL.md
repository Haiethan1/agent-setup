---
name: ship-issue
description: Take a GitHub issue, or a batch of them, from reading it to a reviewed PR in the user's own repos - agy develops, Claude specs and checks, verify, two fresh reviews, then merge only if the repo allows it. Use for "work on issue #N", a list of issues, an overnight run, opening or reviewing your own PR, or wherever docs say "ship-pr" (ValorantApp, party-games).
---

# Ship an issue

This skill is the process. The repo supplies the facts: `AGENTS.md` (verify and e2e commands, branch names,
merge rules, protected paths) and `REVIEW.md` (review rubric; without one, review for correctness and security).
If something needed is missing, leave the PR open and say what is missing.

Already have a finished change? Start at step 5. "Leave PRs open" from the user overrides any merge rule.

## Batches

One issue per Claude session, start to finish, following "Orchestrating multiple issues" in the user
instructions (launch: `hc run --bg --name w-<issue> --cwd <repo> claude "<task>"`, see `hc --skill`).

- Put in each task: the issue, this skill's name, the run's merge choice, and your terminal id.
- Run 2 or 3 at a time. Check agy quota before starting each one.
- Don't run two issues that change the same files at the same time.
- End-to-end tests use fixed ports: one worker runs them at a time. A "port in use" failure means wait and retry.
- A blocked worker: read its screen. Never approve a prompt that merges, deletes, force-pushes or leaves the repo.

## Steps

1. **Understand.** Skip the issue, and say why, if someone else is assigned, an open PR covers it
   (`gh pr list --search "<N>"`) or its branch exists on the remote. Read the issue and `AGENTS.md`.
   Write down the "done when" list. An open decision in the issue means stop and ask.
2. **Worktree.** Branch from the up-to-date integration branch, named as the repo says, in a sibling folder
   (`../<repo>-wt/<branch>`), not the scratchpad. Install dependencies there.
3. **Develop and test** with the `antigravity` skill, in that worktree. The brief is self-contained: the
   done-when list, the files to start from, a failing test first, run the repo's verify command, never weaken
   a test, don't open secret files, don't commit or push, stop after 3 failed attempts.
   Claude writes the code itself only for auth, secrets, hidden information, money or points, CI and protected paths.
4. **Verify.** Claude runs every check `AGENTS.md` asks for, plus end-to-end tests for UI or server changes.
   Confirm a new test fails without the fix. Read the diff against the done-when list and send fixes back to agy.
   Stuck after 3 rounds: stop and report.
5. **PR.** Commit, push and open it against the integration branch, with the issue link, what was verified,
   the verdict, anything skipped, and screenshots for UI changes.
6. **Review**, two fresh reviewers in parallel:
   - **Claude:** Agent tool, `model: sonnet`; `opus` if over ~400 changed lines (not counting lockfiles or generated
     files) or touching auth, secrets, permissions, payments, data migration or deletion, or CI. Not a fork, read-only.
     Give it the PR number and `REVIEW.md`; it reads `gh pr diff` without relying on the description, names the head
     commit, and ends with `VERDICT: ok` or `VERDICT: changes needed`.
   - **Gemini:** the repo's review script if it has one. party-games: `pnpm review-pr <n>` with
     `AGY_RUN="$HOME/.claude/skills/antigravity/scripts/agy-run.sh"`; it posts its own comment and exits 1 when
     the verdict isn't ok. Otherwise `git worktree add --detach <scratchpad>/review <head>`, write `gh pr diff <n>`
     to `pr.diff` in it, and run `agy-run.sh read` there with the same instructions.

   Post each review you ran by hand as a comment headed `## Automated review (Claude <model>)` or `(Gemini)`,
   naming the commit, after checking it for secrets, host names and IPs.

7. **Fix.** Blocker and major findings must be fixed or answered on the PR with the reason; list unfixed minor
   ones there. A verdict covers only the commit it read, so a push needs a new review. A missing verdict counts
   as changes needed. No agreement after 2 rounds: stop and ask the owner.
8. **Merge or hand off.** Merge only if `AGENTS.md` allows it, both verdicts are ok, checks are green and the run
   didn't say leave open. Use `--admin` only where `AGENTS.md` says so. Never merge or approve someone else's PR or
   one labelled `needs-human`, never merge into `main`, never change rulesets or checks.

## Report

Three lines or fewer: issue, PR, ready or blocked (and on what).

If agy runs out of quota (exit 4), stop and report. Don't move the work to Claude without asking.
