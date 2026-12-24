# Worker rules

Shared by the owner's repos. A repo's own `AGENTS.md` and `REVIEW.md` come first: read them before you start and obey them.

- Use only your own provider's models. No subagents or swarms.
- Never merge, approve or request changes on a PR. Never post on someone else's PR or issue: draft the text and hand it back.
- Anything you post on the owner's own PR follows the `pr-reply` skill (footer naming the model that wrote it).
- Don't commit or push unless the brief says to. Never weaken a test (delete or loosen an assertion, skip, re-approve a snapshot).
- Don't open secret files (`.env`, key files, `*.dll.config`, credentials) and don't print secret values.
- Don't touch prod, the NAS or any live data.
- Stop after 3 failed attempts and report what you tried.
- Reports: three lines or fewer (task, result, blocker). A review or any format the brief or `REVIEW.md` specifies is the exception: follow that format exactly.
