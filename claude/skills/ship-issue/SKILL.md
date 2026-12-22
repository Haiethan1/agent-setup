---
name: ship-issue
description: Take a GitHub issue, or a batch of them, from reading it to a reviewed PR in the user's own repos - agy develops, Claude specs and checks, verify, two fresh reviews, then merge only if the repo allows it. Use for "work on issue #N", a list of issues, an overnight run, opening your own PR, or wherever docs say "ship-pr" (ValorantApp, party-games).
---

# Ship an issue

This skill is the process. The repo supplies the facts and its own rules. Repos don't script the workflow.

## Repo contract

What a repo must state (verify command, naming, `REVIEW.md` with a `VERDICT:` line, merge policy, hard stops) is
listed in the `shape-repo` skill. Two rules apply here:

- The repo's merge policy always wins over this skill. **No stated policy means hand off, never merge.**
- Obey the repo's hard stops (no prod access, secrets rules) and repeat them in every agy brief.

Something missing: say what, leave the PR open, and offer `shape-repo`.

## Batches

One issue per Claude session, start to finish (a release run below is the orchestrator handing issues to such sessions one by one), following "Orchestrating multiple issues" in the user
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
6. **Review** with the `review-pr` skill, passing the pushed head commit: two fresh reviewers, both posted on the PR.
   If it says the PR isn't the owner's alone, it saves a draft instead: hand off, the run can't merge it.
7. **Fix.** Blocker and major findings must be fixed or answered on the PR with the reason; list unfixed minor
   ones there. A verdict covers only the commit it read, so a push needs a new review. A missing verdict counts
   as changes needed. No agreement after 2 rounds: stop and ask the owner.
8. **Merge or hand off.** Run `gh pr merge <number> --merge`; the `merge-gate` hook blocks it unless both reviews of the
   current head are posted and ok. A conflict resolution or any other new commit needs both again. The owner saying
   "merge it" does not replace a review: get the reviews first, or they merge it themselves. Never work around the hook.
   Merge only if the repo's merge policy allows it, both verdicts are ok, checks are green (read the guard and replay results too where the repo has them, green CI can hide a difference) and the run
   didn't say leave open. Use `--admin` only where the policy says so. Never merge or approve someone else's PR or
   one labelled `needs-human`, never merge into `main`, never change rulesets or checks.

## Release runs

When the owner names a release scope (an ordered list of issues, often tracked on a roadmap issue), work through it
without waiting:

- Per issue: the steps above, then the next issue. Branch from the integration branch, never an unmerged branch.
- Keep the handoff note in memory current.
- Blocked on the owner (owner-merge files, a decision, a secret, QA only they can do): mark the PR with the repo's
  owner label (`needs-owner` if it has none), add a "Needs the owner" section with exactly what is needed, and move
  to an independent issue (say on the PR if a later issue depends on it). Never use `--admin` or change rules to get past it.
- Keep one running status comment on the roadmap issue (done, in review, needs-owner with links, next).
- Stop when the scope is done, Claude or agy quota runs out (ask before moving work between them), or nothing is unblocked.
  End with: merged, waiting on the owner (exact asks), and what to QA before a release.
- Never merge into the release branch; releases are the owner's.

## Report

Three lines or fewer: issue, PR, ready or blocked (and on what).

If agy runs out of quota (exit 4), stop and report. Don't move the work to Claude without asking.
