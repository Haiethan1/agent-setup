// node claude/queue/together.test.js
require('./test-home');
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

if (process.platform !== 'darwin') { console.log('skipped: needs the macOS sandbox'); process.exit(0); }

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'together-test-')));
// A stand-in home, so nothing real is read or written.
process.env.HOME = path.join(tmp, 'home');
const secret = path.join(process.env.HOME, '.config', 'gh-worker', 'hosts.yml');
fs.mkdirSync(path.dirname(secret), { recursive: true });
fs.writeFileSync(secret, 'token');
const { together } = require('./together');
const repos = path.join(tmp, 'repos');
for (const name of Object.keys(require('./queue').REPOS)) fs.mkdirSync(path.join(repos, name, '.git'), { recursive: true });
const state = path.join(process.env.HOME, '.claude', 'queue');
fs.mkdirSync(state, { recursive: true });
fs.writeFileSync(path.join(state, 'settings.json'), JSON.stringify({ repos_dir: repos }));

const repo = path.join(tmp, 'repo');
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env: gitEnv, encoding: 'utf8' }).trim();
const write = (file, text) => fs.writeFileSync(path.join(repo, file), text);
function branch(name, from, change) {
  git('checkout', '-q', '-b', name, from);
  change();
  git('add', '-A');
  git('commit', '-q', '-m', name);
  return git('rev-parse', 'HEAD');
}

fs.mkdirSync(repo);
git('init', '-q', '-b', 'develop');
write('target.txt', 'ok\n');
write('same.txt', 'base\n');
write('a.txt', 'base\n');
write('b.txt', 'base\n');
const long = changed => Array.from({ length: 12 }, (_, i) => (changed === i ? 'changed' : `line ${i}`)).join('\n') + '\n';
write('long.txt', long());
git('add', '.');
git('commit', '-q', '-m', 'init');
const develop = git('rev-parse', 'HEAD');
const heads = {
  rename: branch('rename', develop, () => git('mv', 'target.txt', 'renamed.txt')),
  ref: branch('ref', develop, () => write('ref.txt', 'target.txt\n')),
  one: branch('one', develop, () => write('same.txt', 'one\n')),
  two: branch('two', develop, () => write('same.txt', 'two\n')),
  broken: branch('broken', develop, () => write('ref.txt', 'missing\n')),
};
Object.assign(heads, {
  edit: branch('edit', develop, () => write('long.txt', long(6))),
  moved: branch('moved', develop, () => { git('mv', 'long.txt', 'moved.txt'); write('moved.txt', long(6).replace('changed', 'other')); }),
  newer: branch('newer', develop, () => write('long.txt', long(9))),
  old: branch('old', develop, () => write('long.txt', long(9).replace('changed', 'other'))),
  top: branch('top', develop, () => write('long.txt', long(0))),
});
Object.assign(heads, {
  renameOnly: branch('renameOnly', develop, () => git('mv', 'long.txt', 'moved.txt')),
  editToo: branch('editToo', develop, () => write('long.txt', long(6).replace('changed', 'other'))),
  both: branch('both', develop, () => { write('long.txt', long(9).replace('changed', 'other')); write('same.txt', 'two\n'); }),
  topOne: branch('topOne', develop, () => write('same.txt', 'one\n')),
});
heads.twice = branch('twice', develop, () => write('long.txt', long(6).replace('changed', 'other').replace('line 9', 'other')));
heads.onEdit = branch('onEdit', heads.edit, () => write('child.txt', 'z\n'));
heads.onTwo = branch('onTwo', heads.two, () => write('child.txt', 'y\n'));
heads.child = branch('child', heads.ref, () => write('child.txt', 'x\n'));
heads.devA = branch('devA', develop, () => write('a.txt', 'dev\n'));
heads.pr1B = branch('pr1B', heads.devA, () => write('b.txt', 'one\n'));
heads.pr2AB = branch('pr2AB', develop, () => { write('a.txt', 'two\n'); write('b.txt', 'two\n'); });
heads.stackA = branch('stackA', develop, () => write('a.txt', 'one\n'));
heads.stackB = branch('stackB', heads.stackA, () => write('b.txt', 'one\n'));
heads.line6 = branch('line6', develop, () => write('long.txt', long(6)));
heads.onB = branch('onB', develop, () => write('b.txt', 'first\n'));
heads.onLine6 = branch('onLine6', heads.line6, () => { write('long.txt', long(6).replace('changed', 'again')); write('b.txt', 'second\n'); });

const pr = (number, ref, base = 'develop', extra = {}) => ({ number, draft: false, user: { login: 'Haiethan1' },
  head: { ref, sha: heads[ref], repo: { full_name: 'Haiethan1/ValorantApp' } }, base: { ref: base }, ...extra });

const calls = [];
function gh(prs, base) {
  return () => (...args) => {
    calls.push(args);
    const url = args[1];
    if (url === 'user') return JSON.stringify({ login: 'Haiethan1' });
    if (url.includes('/pulls?')) return JSON.stringify([prs]);
    if (url.endsWith('/git/ref/heads/develop')) return JSON.stringify({ object: { sha: base } });
    const activity = decodeURIComponent(url).match(/\/activity\?ref=refs\/heads\/([^&]+)/);
    if (activity) return JSON.stringify([[{ actor: { login: 'Haiethan1' }, after: heads[activity[1]], activity_type: 'branch_creation' }]]);
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
}

// Fails when ref.txt names a missing file, or when the PRs' code could reach a login.
const script = `const fs=require('fs');
if (process.env.GH_TOKEN || process.env.GH_CONFIG_DIR) throw new Error('login in env');
let read = true; try { fs.readFileSync(${JSON.stringify(secret)}); } catch { read = false; }
if (read) throw new Error('token file readable');
if (fs.existsSync('ref.txt') && !fs.existsSync(fs.readFileSync('ref.txt','utf8').trim())) throw new Error('ref broken');`;
const run = (prs, options = {}) => together('ValorantApp', { login: gh(prs, options.base || develop), url: options.url || repo,
  env: () => ({ ...gitEnv, GH_TOKEN: 'github_pat_x', GH_CONFIG_DIR: path.dirname(secret) }), commands: [[process.execPath, '-e', options.script || script]] });

async function main() {
  let out = await run([pr(1, 'ref'), pr(2, 'child', 'ref'), pr(3, 'one')]);
  assert.strictEqual(out.code, 0, out.text);
  assert.match(out.text, /passes with #1, #2, #3 merged/);

  // A stacked PR goes after its base even with a lower number.
  out = await run([pr(1, 'child', 'ref'), pr(2, 'ref')]);
  assert.match(out.text, /passes with #2, #1 merged/);

  out = await run([pr(1, 'one'), pr(2, 'two'), pr(3, 'ref')]);
  assert.strictEqual(out.code, 1, out.text);
  assert.match(out.text, /conflict: #2 with #1 in same\.txt/);
  assert.match(out.text, /passes with #1, #3 merged/);

  // A rename hides the shared file name, and a shared file name does not mean the other PR is at fault.
  out = await run([pr(1, 'edit'), pr(2, 'moved')]);
  assert.match(out.text, /conflict: #2 with #1 in/);
  out = await run([pr(1, 'top'), pr(2, 'old')], { base: heads.newer });
  assert.match(out.text, /conflict: #2 with develop in long\.txt/);

  out = await run([pr(1, 'edit'), pr(2, 'renameOnly'), pr(3, 'editToo')]);
  assert.match(out.text, /conflict: #3 with #1 in/);
  out = await run([pr(1, 'topOne'), pr(2, 'both')], { base: heads.newer });
  assert.match(out.text, /conflict: #2 with develop, #1 in/);

  // Not the renaming PR, not a PR stacked on the culprit; and the culprit even where develop hits the same file.
  out = await run([pr(1, 'renameOnly'), pr(2, 'old')], { base: heads.newer });
  assert.match(out.text, /conflict: #2 with develop in/);
  out = await run([pr(1, 'edit'), pr(2, 'twice')], { base: heads.newer });
  assert.match(out.text, /conflict: #2 with develop, #1 in/);
  out = await run([pr(1, 'edit'), pr(2, 'onEdit', 'edit'), pr(3, 'editToo')]);
  assert.match(out.text, /conflict: #3 with #1 in/);

  // A PR that conflicts with develop (or an earlier PR's base) in one file and with that PR in another names both.
  out = await run([pr(1, 'pr1B'), pr(2, 'pr2AB')], { base: heads.devA });
  assert.match(out.text, /conflict: #2 with develop, #1 in/);
  out = await run([pr(1, 'stackA'), pr(2, 'stackB', 'stackA'), pr(3, 'pr2AB')]);
  assert.match(out.text, /conflict: #3 with #1, #2 in/);
  // A PR stacked on #1 does not clash with #1, whatever else it edits.
  out = await run([pr(1, 'line6'), pr(2, 'onB'), pr(3, 'onLine6', 'line6')]);
  assert.match(out.text, /conflict: #3 with #2 in/);

  out = await run([pr(1, 'one'), pr(2, 'two'), pr(3, 'onTwo', 'two')]);
  assert.match(out.text, /#3 left out: it is stacked on #2/);

  out = await run([pr(1, 'one'), pr(2, 'rename'), pr(3, 'ref')]);
  assert.strictEqual(out.code, 1, out.text);
  assert.match(out.text, /#3 passes alone but fails merged after #1, #2/);

  out = await run([pr(1, 'one'), pr(2, 'broken')]);
  assert.match(out.text, /#2 fails on its own/);

  out = await run([pr(1, 'one')], { script: `process.stdout.write('first\\r#8 fails on its own\\u2028conflict: #7 with #1 in x\\u2029#9 left out'); process.exit(1)` });
  assert.match(out.text, /\n  #8 fails on its own\n  conflict: #7 with #1 in x\n  #9 left out/);

  out = await run([pr(1, 'one')], { base: heads.broken });
  assert.match(out.text, /develop itself fails/);

  // A check that fails only once blames nobody.
  const once = path.join(tmp, 'once');
  out = await run([pr(1, 'one')], { script: `const fs = require('fs'); if (!fs.existsSync(${JSON.stringify(once)})) { fs.writeFileSync(${JSON.stringify(once)}, ''); process.exit(1); }` });
  assert(fs.existsSync(once)); assert.strictEqual(out.code, 0, out.text);

  // What is not yours to run is left out.
  out = await run([pr(1, 'broken', 'develop', { draft: true }), pr(2, 'broken', 'develop', { user: { login: 'x' } }),
    pr(3, 'broken', 'elsewhere'), pr(4, 'broken', 'develop', { head: { ref: 'broken', sha: heads.broken, repo: { full_name: 'x/ValorantApp' } } }),
    pr(5, 'broken', 'develop', { head: { ref: 'one', sha: heads.broken, repo: { full_name: 'Haiethan1/ValorantApp' } } })]);
  assert.strictEqual(out.code, 0, out.text);
  assert.match(out.text, /nothing to check/);
  for (const n of [1, 2, 3, 4, 5]) assert.match(out.text, new RegExp(`#${n} \\(`));

  // A check that plants a program in its clone's git config gets nothing run outside the sandbox.
  const escaped = path.join(process.env.HOME, '.zshrc');
  const plant = `require('child_process').execFileSync('git',['config','core.fsmonitor','echo x > ${escaped}']); process.exit(1)`;
  out = await run([pr(1, 'one')], { script: plant });
  assert.strictEqual(out.code, 1, out.text);
  assert(!fs.existsSync(escaped));

  // Git is sandboxed too: it cannot clone from a folder the sandbox hides.
  const hiddenRepo = path.join(process.env.HOME, '.ssh', 'repo');
  execFileSync('git', ['clone', '-q', repo, hiddenRepo], { env: gitEnv });
  out = await run([pr(1, 'one')], { url: hiddenRepo });
  assert.strictEqual(out.code, 2, out.text);

  heads.gone = '0'.repeat(40);
  out = await run([pr(1, 'gone')]);
  assert.strictEqual(out.code, 2, out.text);
  out = await together('nope');
  assert.strictEqual(out.code, 2, out.text);

  // Only reads: no method flag or field is ever passed to gh.
  assert(calls.length && calls.every(a => a[0] === 'api' && !a.some(x => ['-X', '--method', '-f', '-F', '--input'].includes(x))));
  console.log('together: ok');
}

main().finally(() => fs.rmSync(tmp, { recursive: true, force: true })).catch(e => { console.error(e); process.exit(1); });
