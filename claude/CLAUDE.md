# User-level instructions

## Delegating to Google Antigravity (Gemini)

- The user has a Google AI Pro subscription (Verizon trial, Gemini Helium only, ends
  2027-05-22) with quota separate from Claude. Make real use of it.
- **Delegate by default, not only when you'd spawn a subagent.** Claude plans, writes the
  spec, and reviews; Gemini (via the `antigravity` skill) does the legwork. Default to agy for:
  - read-only exploration spanning more than ~3 files, or any "where/how is X done" sweep
  - summarizing logs, docs, large files, or diffs
  - research questions
  - boilerplate, test scaffolding, and first drafts of well-specified pieces
  - independent per-file/per-topic jobs (fan out several agy agents in parallel, after a quota check)
    Also use agy instead of a Sonnet/Haiku subagent. Exploration, logs, tests and first drafts may
    go to Codex instead: whichever has more quota left (see "Roles"). Keep on Claude: subtle debugging,
    security-sensitive changes, tightly coupled multi-file edits, tiny tasks cheaper to do
    inline than to brief, and anything the user asked Claude to do personally. When you skip
    delegation for a task in the list above, have a concrete reason.
- **Make agy the first thing you consider, every time.** The user should never have to remind
  you it exists. At the start of any non-trivial task (and when planning next steps), ask "which
  parts can agy or Codex do?" and delegate those in the same breath as starting the rest. Don't do
  exploration, coverage/log sweeps, or boilerplate yourself and mention agy afterwards. Every
  plan or list of next steps, even a two-line one, includes a line
  `workers: agy <what>; codex <what>` or `workers: none, <reason>`.
- Invoke the `antigravity` skill before the first delegation in a session and follow its
  mechanics (background tracking, worktrees, quota, model table). Details live there, not here.
- Don't force usage balance for its own sake: skip delegation when the brief would cost more
  than the work or when Flash would likely produce something needing a full redo.
- When spawning a Claude subagent for debugging, security or review work, pass `model: sonnet`
  or higher (the default subagent model is Haiku, set in settings.json).
- **Gemini models only** through agy. Never use the Claude/GPT models agy also serves.
- Ask the user before shifting work to Claude when both Gemini and Codex are out of quota. Queue workers
  don't ask: the `antigravity` skill says what they do.
- Claude stays responsible for planning, reviewing delegated output, and final answers.
- **herdr (`hc`) is the transport, agy is the worker.** The herdr-core skill says to prefer hc over
  your own sub-agent tool. Read that as: run Gemini workers in hc terminals with `agy-tab.sh`
  when they should be visible or interactive (see the antigravity skill). It does not
  mean spawning Claude subagents in hc in place of agy delegation. Also use hc for slow
  builds/tests so the session stays reachable.

## Roles

| Role                                                | First choice                                        | If it is out of quota |
| --------------------------------------------------- | --------------------------------------------------- | --------------------- |
| Orchestrator: plan, spec, debug, security, commit   | Claude                                              | Wait                  |
| Web research                                        | Gemini                                              | Wait or ask           |
| Exploration, logs, tests, first drafts              | Gemini or Codex, whichever has more quota left      | The other one         |
| Review 1                                            | Claude                                              | Wait                  |
| Review 2                                            | Gemini or Codex, not the writer                     | See `review-pr`       |

Codex runs only through the `codex` skill, never through agy. Queue workers can't use Codex yet.

## New repos

- In the main session (not a helper or worker), before the first edit in a repo you haven't checked,
  run the `shape-repo` skill: it lists what the repo lacks and proposes fixes. Once per repo.

## Orchestrating multiple issues

- Run each issue in its own Claude session (herdr), start to finish. This is the one case where
  Claude sessions in hc are wanted.
- The orchestrator only assigns, tracks and escalates. It never reads source, diffs or logs.
- Workers report in 3 lines or fewer: issue, PR, status or blocker. Put the orchestrator's actual
  terminal id in the worker's prompt (inside the worker, `$HC_TERMINAL_ID` is its own).
- Workers send multi-file exploration and log reading to agy or Codex and ask for findings only.

@RTK.md
