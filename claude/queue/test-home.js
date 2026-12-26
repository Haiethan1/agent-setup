// Queue lock ports: 47610 (script), 47611-47612 (repos), 47613 (automerge), 47614 (clash checks).
// Redirect HOME so no test run can write to the real ~/.claude/queue.
const fs = require('fs'), os = require('os'), path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-home-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;

process.on('exit', () => {
  const queueDir = path.join(tmp, '.claude', 'queue');
  if (fs.existsSync(queueDir)) {
    const files = fs.readdirSync(queueDir, { recursive: true });
    console.error(`test-home: test wrote to .claude/queue: ${files.join(', ') || '(empty dir)'}`);
    process.exitCode = 1;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});
