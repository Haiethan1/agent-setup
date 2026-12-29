// Run the tracked suite in an isolated home, even when a test fails.
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const root = path.resolve(__dirname, '..');
process.chdir(root);
const mode = process.argv[2];
if (process.argv.length > 3 || (mode && mode !== '--linux' && mode !== '--macos')) {
  console.error('Usage: node scripts/test.js [--linux | --macos]');
  process.exit(1);
}
const readList = name => fs.readFileSync(path.join(__dirname, name), 'utf8').trim().split('\n').filter(Boolean);
const expected = readList('test-files.txt');
const macos = readList('test-files-macos.txt');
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
const macosSet = new Set(macos);
if (!macos.length || macosSet.size !== macos.length || macos.some(f => !expected.includes(f))) {
  console.error('macOS test list is empty, has duplicates, or has entries missing from test-files.txt.');
  console.error('Only in test-files-macos.txt:', macos.filter(f => !expected.includes(f)).join(', ') || '(none)');
  failures.push('macOS test list');
}
const files = mode === '--macos' ? macos : mode === '--linux' ? tracked.filter(f => !macosSet.has(f)) : tracked;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-setup-tests-'));
try {
  for (const file of files) {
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
} else console.log(`\nAll ${files.length} test files passed.`);
