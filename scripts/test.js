// Run the tracked suite in an isolated home, even when a test fails.
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const root = path.resolve(__dirname, '..');
process.chdir(root);
const expected = fs.readFileSync(path.join(__dirname, 'test-files.txt'), 'utf8').trim().split('\n').filter(Boolean);
const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
  .split('\0').filter(f => f.endsWith('.test.js')).sort();
const failures = [];
if (!expected.length || new Set(expected).size !== expected.length ||
    JSON.stringify([...expected].sort()) !== JSON.stringify(tracked)) {
  console.error('Test manifest differs from tracked test files.');
  console.error('Only in manifest:', expected.filter(f => !tracked.includes(f)).join(', ') || '(none)');
  console.error('Only in git:', tracked.filter(f => !expected.includes(f)).join(', ') || '(none)');
  failures.push('test manifest');
}
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-setup-tests-'));
try {
  for (const file of tracked) {
    console.log(`\nRunning ${file}`);
    const result = spawnSync(process.execPath, [file], {
      stdio: 'inherit', env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config') },
    });
    if (result.status !== 0) failures.push(file);
  }
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
if (failures.length) {
  console.error(`\nFailed: ${failures.join(', ')}`);
  process.exitCode = 1;
} else console.log(`\nAll ${tracked.length} test files passed.`);
