# Roadmap format

What the queue reads. One **umbrella** issue lists **releases**; each release issue lists its **work issues**.

```
Umbrella roadmap
├── Release v0.1.0   (first open one = active)
│   ├── #12
│   └── #13
└── Release v0.2.0
```

## Umbrella issue (one per repo, stays open)

Title: `Umbrella: <repo> roadmap`

```markdown
<one line: what the project is heading toward>

## Releases

1. #10 v0.1.0
2. #11 v0.2.0
```

## Release issue (one per release)

Title: `Roadmap: v0.1.0`

```markdown
Goal: <one or two lines: what is true when this ships>

## Up next

1. #12 <short note>
2. #13 <short note>
```

## Work issue

```markdown
<the problem, or what you want>

## Done when
- [ ] <something checkable>
```

## Planning rules

- All future work belongs to a planned release. An open issue in no release is backlog.
- Backlog can join an upcoming release at any time, never the active one unless the owner says so.
- Urgent prod bugs (`bug` + `urgent`) are the exception.
- Versions: a new project starts at `v0.1.0`, an app already live at `v1.0.0`.
- The umbrella holds only the goal line and `## Releases`. Status and notes go in comments.

## New issues

Agents create most issues, so each repo's `AGENTS.md` carries the planning rules above and these (agents there don't read this file).

- Search open and closed issues first.
- Write the problem, then `## Done when`. Where the owner must decide something, make that an item.
- The owner asked for the work: add it to the release they name (the active one only if they say so). If they named none, propose an upcoming one and ask.
- Found by the agent (follow-up, bug, idea). Unattended workers write findings only to the local leftovers file named in the run message. Attended agents tell the owner in the session. Agents never post or file security or data-loss findings on GitHub. Leave other findings in the backlog and say which release they would fit.
- If it looks like an urgent prod bug, say so at once and ask the owner to label it.
- A new release (next minor version, listed on the umbrella) only when the owner agrees. Closing a release is the owner's.
- Agents never add `urgent`. They add `agent:ready` only through the owner's `ready-release` skill, after the owner approves the list.

## Rules that break the queue if missed

- Headings are exactly `## Releases` and `## Up next`.
- Under them, every list item is `1. #123 ...` (number, dot, space, issue). No bullets, checkboxes, tables or "#123" at the start of a plain line. **One bad line stops the whole queue, for every repo.** Put other notes above the heading or under another `##` heading.
- Only the umbrella issue may have a `## Releases` heading (`queue add` takes the first of your open issues that has one).
- You (the owner) must be the author and last editor of the umbrella and release issues.
- Order is priority. The first open release is the active one.
- Finishing a release: **you** close its issue, and the next one becomes active.

## What makes a work issue run

- It is listed in the active release and `agent:ready` was added with your login (by you, or by `ready-release` once you approve).
- Edit its title or body afterwards and you must remove and re-add the label.
- It is skipped if it has sub-issues, an open PR, an open "blocked by" issue, another assignee, or one of the labels `umbrella`, `blocked`, `decision`, `needs-owner`, `needs-human`, `agent:waiting`.
- Exception: `bug` + `urgent` (both added by you) runs even outside the active release.
- Optional labels (create them in the repo first): `priority: high` (added by you; runs even when Gemini is low), `gemini-best` (still starts after 80% weekly Claude usage).

## Setting up a new repo

1. A `develop` branch with `AGENTS.md`, `REVIEW.md` and CI workflows.
2. Labels: `agent:ready`, `agent:developing`, `agent:reviewing`, `agent:waiting`, `needs-owner`, `bug`, `urgent`.
3. The umbrella and release issues above. Put "Planning rules" and "New issues" into the repo's `AGENTS.md`.
4. Give the limited GitHub token access to the repo.
5. Check it out next to your other queue repos (name up to 23 letters, digits or `-`), then run `queue add <path>` with no workers running.

The `shape-repo` skill checks for what is missing. Full details: [queue.md](queue.md).
