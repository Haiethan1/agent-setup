// node agy-nudge.test.js
require('../queue/test-home');
const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nudge-')); // the hook's marker files go here
const nudged = (file, extra = {}) => {
  const env = { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  delete env.QUEUE_WORKER;
  const r = spawnSync(process.execPath, [path.join(__dirname, 'agy-nudge.js')],
    { input: JSON.stringify({ session_id: 's', tool_input: { file_path: file } }), env: { ...env, ...extra }, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout.includes('"deny"');
};
const code = path.resolve('/nowhere/project/a.js'); // never created

assert(!nudged(code, { QUEUE_WORKER: 'ValorantApp#1' }));
assert(nudged(code), 'first write of a new code file is denied');
assert(!nudged(code), 'the retry passes');
for (const file of ['/tmp/x.js', '/private/tmp/claude-501/s/scratchpad/x.py', path.join(tmp, 'x.sh'), path.join(fs.realpathSync(tmp), 'x.ts')])
  assert(!nudged(file), file);
assert(nudged(path.resolve('/nowhere/tmp-project/a.py')));
fs.rmSync(tmp, { recursive: true });
console.log('ok');
