// Queue lock ports: 47610 (script), 47611-47612 (repos), 47613 (automerge), 47614 (clash checks).
// Redirect HOME so no test run can write to the real ~/.claude/queue.
const fs = require('fs'), net = require('net'), os = require('os'), path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-home-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;

// The queue's lock ports (47610-47619) move to a block of this process, so a test run and a real merge never block each other.
const block = 20000 + process.pid % 2500 * 10, listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (port, ...rest) {
  return listen.call(this, port >= 47610 && port < 47620 ? block + port - 47610 : port, ...rest);
};

process.on('exit', () => {
  const queueDir = path.join(tmp, '.claude', 'queue');
  if (fs.existsSync(queueDir)) {
    const files = fs.readdirSync(queueDir, { recursive: true });
    console.error(`test-home: test wrote to .claude/queue: ${files.join(', ') || '(empty dir)'}`);
    process.exitCode = 1;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});
