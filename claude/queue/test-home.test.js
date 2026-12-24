require('./test-home');
// node claude/queue/test-home.test.js
const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

const repo = path.join(__dirname, '..', '..');
const testHome = path.join(__dirname, 'test-home.js');
const queuePath = path.join(__dirname, 'queue.js');

// (a) default log writer triggers non-zero exit and leaves the parent temp HOME untouched.
const outerHome = fs.mkdtempSync(path.join(os.tmpdir(), 'outer-home-'));
try {
  const script = `require(${JSON.stringify(testHome)}); require(${JSON.stringify(queuePath)}).DEPS.log({ test: true });`;
  const r = spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, HOME: outerHome, USERPROFILE: outerHome },
    encoding: 'utf8',
  });
  assert.notStrictEqual(r.status, 0, `expected non-zero exit, got ${r.status}`);
  assert.match(r.stderr, /queue\.log/, `expected stderr to name queue.log, got: ${r.stderr}`);
  assert.deepStrictEqual(fs.readdirSync(outerHome), [], 'outer HOME must stay untouched');
} finally {
  fs.rmSync(outerHome, { recursive: true, force: true });
}

// (b) every claude/**/*.test.js requires test-home as its first require.
function findTests(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? findTests(p) : e.name.endsWith('.test.js') ? [p] : [];
  });
}

const tests = findTests(path.join(repo, 'claude')).sort();
assert(tests.length >= 9, `expected test files under claude/, found ${tests.length}`);
const missing = [];
for (const file of tests) {
  const src = fs.readFileSync(file, 'utf8').replace(/\/\/.*$/gm, '');
  const m = src.match(/\brequire\((['"])([^'"]+)\1\)/);
  const resolved = m ? path.resolve(path.dirname(file), m[2]) : null;
  if (resolved !== testHome && resolved !== testHome.slice(0, -3))
    missing.push(path.relative(repo, file));
}
assert.deepStrictEqual(missing, [], `test files missing test-home as first require: ${missing.join(', ')}`);

console.log(`ok: test-home (${tests.length} test files checked)`);
