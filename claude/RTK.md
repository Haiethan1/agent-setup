# Command output

Command output here is condensed to save tokens, keeping every signal and
dropping costly noise. Treat it as the complete result for normal commands,
and batch related commands into one call to avoid extra turns. For diffs,
reviews, and exact file contents, use `rtk bypass <cmd>`.
Truncated results state their recovery path in their own output. Re-run a
command as `rtk bypass <cmd>` when its result is unusable: empty when
output was clearly expected, contradicting its exit code, or garbled.
