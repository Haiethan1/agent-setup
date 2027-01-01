// PostToolUse hook for queue workers only: tells the worker, once, to hand off before a limit cuts it off.
const fs = require('fs'), os = require('os'), path = require('path');
const q = require('./queue');
const w = require('./workers');

// Why this worker should hand off now, or null. Unknown usage says nothing: it only stops new workers.
function due(usage, forced) {
  if (forced) return 'the owner asked';
  if (usage?.five_hour.used >= w.HANDOFF_FIVE) return `5-hour usage is ${usage.five_hour.used}%`;
  if (usage?.seven_day.used >= w.HANDOFF_WEEK) return `weekly usage is ${usage.seven_day.used}%`;
  return null;
}

module.exports = { due };

if (require.main === module) {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const key = process.env.QUEUE_WORKER;
  const told = path.join(os.tmpdir(), `queue-handoff-${input.session_id}`);
  if (key && !input.agent_id && !fs.existsSync(told)) { // a subagent cannot close the issue
    const why = due(w.claudeUsage(), fs.existsSync(w.handoffFlag(q.STATE_DIR, w.workerName(key))));
    if (why) {
      const note = w.notePath(key);
      fs.writeFileSync(told, '');
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse',
        additionalContext: `Hand off now (${why}). Follow "Queue checkpoint (handoff)" in the ship-issue skill; the note goes in ${note}.` } }));
    }
  }
}
