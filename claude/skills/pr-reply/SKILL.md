---
name: pr-reply
description: Write anything that gets posted on a GitHub PR or issue - review comments, replies to contributors, review summaries, approvals or change requests - in the user's repos. Adds the Claude-written footer and enforces that the user reads every message to another person before it is sent (except a review they typed a request for, via review-pr). Use for "reply to", "comment on #N", "post the findings". To review a PR, use review-pr.
---

# Reply on a PR

Anything posted to GitHub in the user's name carries a footer, and a human reads it first when it goes to someone else (the one exception: `review.js start <pr> --post`, below).

## Footer

Last line of every comment, review body and PR description we post, after a blank line. Name the model that
wrote the text (Claude, Gemini or Codex; each one that drafted it):

- User read it first: `🤖 Written by Claude, reviewed and approved by Ethan`
- Automated, nobody read it (own PRs, and `review-pr`'s `--post`): `🤖 Written by Gemini, automated review, not read by a human`

Inline review comments: footer on the review summary only, not on every line.
Never post without a footer. Never claim "approved by Ethan" for text he didn't see.
Gemini (agy) and Codex workers follow this skill too, but never post on someone else's PR: they draft, Claude shows the user, then posts.
The one exception to reading first is `review.js start <pr> --post`, under `review-pr`'s rules (Claude only).

## Who gets what

| Target                                                                                                                    | Before sending                                               |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Someone else's PR or issue (friends, contributors)                                                                        | Always show the user the full text and wait for a clear yes (except `review-pr --post`). |
| The user's own PR: automated reviews, fix notes, status comments made during a ship-issue or release run the user started | Send without asking, automated footer.                       |
| Anything else on the user's own PR                                                                                        | Show it first, unless the user said to send it.              |

"Unless stated otherwise" means a standing instruction from the user for that kind of message. For a review the user typed a request for, `review-pr` posts it unread. A `review-pr` draft for someone else's PR already carries the approved footer: don't read it, open it for the owner as
`review-pr` says, and post it only with that skill's `post` command, after a clear yes. A "yes" to one
draft covers that draft only. Edited after approval? Show it again.

## Flow

1. Reviewing a PR: use `review-pr`, which replaces steps 1-4 for someone else's PR. Otherwise follow the repo's `REVIEW.md` (or AGENTS.md). Findings need file:line and a concrete failure.
2. Draft: lead with the verdict (ok, or what blocks merge), then the few things that matter. Be kind and specific to
   contributors; they are friends. Ask for fixes as a short list. No praise padding, no unverified claims: say
   what you tested and what you didn't.
3. Show the exact final text, footer included, and wait.
4. Post with `gh pr comment <n> --body-file <file>` (or `gh pr review --comment`).
5. Never approve or request changes on a contributor's PR yourself; only `review.js` does that, under `review-pr`'s rules.
   Never merge it. Otherwise only comment.
6. Confirm to the user what was posted and where.
