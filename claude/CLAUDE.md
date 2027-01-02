# User-level instructions

## Delegating to Google Antigravity (Gemini)

- Google AI Pro (Verizon trial, Gemini Helium only, ends 2027-05-22) has quota separate from Claude. Make real use of it.
- **Delegate by default, not only when you'd spawn a subagent.** Claude plans, writes the spec and reviews; Gemini does the
  legwork: read-only exploration over ~3 files or any "where/how is X done" sweep, summarizing logs/docs/large files/diffs,
  research, boilerplate, test scaffolding, first drafts of well-specified pieces, and independent per-file/per-topic jobs
  (fan out in parallel, after a quota check). Use agy instead of a Sonnet/Haiku subagent. Exploration, logs, tests and
  first drafts may go to Codex instead: whichever has more quota left (see "Roles").
- Keep on Claude: subtle debugging, security-sensitive changes, tightly coupled multi-file edits, tiny tasks cheaper to do
  inline than to brief, and anything the user asked Claude to do personally. Skipping delegation needs a concrete reason.
- Don't force usage balance: skip delegation when the brief would cost more than the work, or Gemini would likely produce something needing a full redo.
- **Consider agy first, every time**, at the start of any non-trivial task and when planning next steps: ask which parts agy or Codex can do and
  delegate them in the same breath as starting the rest. Don't do exploration, coverage/log sweeps or boilerplate yourself and mention agy afterwards. Every plan or list of next steps, even
  a two-line one, includes a line `workers: agy <what>; codex <what>` or `workers: none, <reason>`.
- Invoke the `antigravity` skill before the first delegation in a session and follow its mechanics.
- **Gemini models only** through agy. Never use the Claude/GPT models agy also serves.
- When spawning a Claude subagent for debugging, security or review work, pass `model: sonnet` or higher (the default is Haiku).
- Ask the user before shifting work to Claude when both Gemini and Codex are out of quota. Queue workers don't ask: the
  `antigravity` skill says what they do.
- Claude stays responsible for planning, reviewing delegated output, and final answers.
- `hc` is the transport, agy is the worker: use `agy-tab.sh` for visible or interactive Gemini workers, not Claude subagents
  in hc. Also use hc for slow builds/tests.

## Roles

| Role                                                | First choice                                        | If it is out of quota |
| --------------------------------------------------- | --------------------------------------------------- | --------------------- |
| Orchestrator: plan, spec, debug, security, commit   | Claude                                              | Wait                  |
| Web research                                        | Gemini                                              | Wait or ask           |
| Exploration, logs, tests, first drafts              | Gemini or Codex, whichever has more quota left      | The other one         |
| Review 1                                            | Claude                                              | Wait                  |
| Review 2                                            | Gemini or Codex, not the writer                     | See `review-pr`       |

Codex runs only through the `codex` skill, never through agy.
Queue workers run one review, by Codex or Gemini (see `review-pr`); `queue merge` does the Claude review itself.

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
