// node check-registered.test.js
// Runs only the hooks check at the end of install.sh, never the whole installer.
require('../queue/test-home');
const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

const repo = path.join(__dirname, '..', '..');
const installer = fs.readFileSync(path.join(repo, 'install.sh'), 'utf8');
const marker = installer.indexOf('# Hooks check:');
assert(marker > 0);
const tail = installer.slice(marker);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-'));
fs.mkdirSync(path.join(home, '.claude'));
const run = (settings, env = {}, status = 0) => {
  const file = path.join(home, '.claude', 'settings.json');
  fs.rmSync(file, { force: true });
  if (settings !== undefined) fs.writeFileSync(file, typeof settings === 'string' ? settings : JSON.stringify(settings));
  const r = spawnSync('/bin/bash', ['-c', `set -eu\nrepo="$1"\n${tail}`, 'bash', repo],
    { env: { ...process.env, HOME: home, USERPROFILE: home, ...env }, encoding: 'utf8' });
  assert.strictEqual(r.status, status, r.stderr);
  return r.stderr;
};
const example = () => structuredClone(require('../settings.hooks.json'));
const changed = change => { const s = example(); const [nudge, gate] = s.hooks.PreToolUse; change(gate, nudge); return s; };

assert.strictEqual(run(example()), '');
assert.strictEqual(run(changed(gate => { // the live shape: an absolute Windows path, another hook beside it
  gate.hooks[0].command = 'node "C:/Users/x/.claude/hooks/merge-gate.js"'.split('/').join(path.win32.sep);
  gate.hooks.unshift({ type: 'command', command: 'rtk hook claude' });
  gate.matcher = 'Bash|PowerShell';
})), '');
for (const [name, settings] of Object.entries({
  'no file': undefined, 'bad JSON': '{', null: 'null', 'no hooks': {},
  'no onFailure': changed(gate => delete gate.hooks[0].onFailure),
  'wrong matcher': changed(gate => { gate.matcher = 'Write'; }),
  'wrong event': { hooks: { PostToolUse: example().hooks.PreToolUse } },
  disabled: { ...example(), disableAllHooks: true },
})) assert.match(run(settings, {}, 1), /WARNING: HOOKS ARE NOT SET UP/, name);
const noNudge = run(changed((gate, nudge) => { nudge.hooks = []; }), {}, 1);
assert.match(noNudge, /agy-nudge\.js is not registered/);
assert.doesNotMatch(noNudge, /merge-gate\.js is not/);
assert.match(run(example(), { PATH: '/bin' }, 1), /WARNING/, 'node missing'); // /bin has cat but no node
fs.rmSync(home, { recursive: true });
console.log('ok');
