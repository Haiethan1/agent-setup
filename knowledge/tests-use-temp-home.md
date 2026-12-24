# Tests use a temporary home directory

**What happened:** A test called code with its default logger, which appended to the real `~/.claude/queue/queue.log`; reproduced (that the one stray line came from a development run is inferred).

**Do instead:** Point `HOME` and `USERPROFILE` at a temporary folder in tests and fail the run if real state is written.

**Evidence:** https://github.com/Haiethan1/agent-setup/issues/71 and PR https://github.com/Haiethan1/agent-setup/pull/75 (not yet merged when written).
