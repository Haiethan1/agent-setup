// Exercise a tracked copy away from both git and the configured repositories.
require('./test-home');
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { execFileSync, spawnSync } = require('child_process');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-relocated-'));
const copy = path.join(temp, 'copy'), repos = path.join(temp, 'repos'), home = path.join(temp, 'home');
process.env.HOME = home;
process.env.USERPROFILE = home;
process.on('exit', () => fs.rmSync(temp, { recursive: true, force: true }));
const source0 = path.resolve(__dirname, '../..');
for (const file of execFileSync('git', ['ls-files', '-z'], { cwd: source0, encoding: 'utf8' }).split('\0').filter(Boolean)) {
  if (/(^|\/)\.env|\.dll\.config$|(^|\/)(credentials|[^/]*\.key)$/.test(file)) continue;
  const source = path.join(source0, file), target = path.join(copy, file);
  if (!fs.existsSync(source) || !fs.statSync(source).isFile()) continue;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}
const q = require(path.join(copy, 'claude/queue/queue'));
const w = require(path.join(copy, 'claude/queue/workers'));
const ui = require(path.join(copy, 'claude/queue/ui'));
const state = path.join(home, '.claude/queue'), settings = path.join(state, 'settings.json');
for (const name of Object.keys(q.REPOS)) fs.mkdirSync(path.join(repos, name, '.git'), { recursive: true });
fs.mkdirSync(state, { recursive: true });
fs.writeFileSync(settings, JSON.stringify({ repos_dir: repos }));
assert.strictEqual(w.reposDir(), fs.realpathSync(repos));
assert.ok(w.prompt('party-games#17').includes(path.join(fs.realpathSync(repos), 'party-games-wt/queue-17.leftovers.md')));
assert.strictEqual(w.notePath('party-games#17'), path.join(fs.realpathSync(repos), 'party-games-wt/queue-17.handoff.md'));
// A planted worktree is rejected before git or the network can run.
fs.mkdirSync(path.join(repos, 'party-games-wt/queue-17'), { recursive: true });
assert.throws(() => w.worktree('party-games', 17, { env: () => ({ PATH: process.env.PATH }) }), e => e instanceof q.Refused && e.message.includes('not as git made them'));
assert.ok(w.guarded({ root: copy, repos, home, env: { PATH: '' } }).folders.includes(path.join(repos, 'agent-setup')));

// The page reads a worker's branch from the configured folder.
const tree = path.join(repos, 'party-games-wt/queue-18');
fs.mkdirSync(path.join(tree, 'record'), { recursive: true });
fs.writeFileSync(path.join(tree, '.git'), 'gitdir: record\n');
fs.writeFileSync(path.join(tree, 'record/HEAD'), 'ref: refs/heads/PG-18\n');
assert.strictEqual(ui.branchOf('party-games#18'), 'PG-18');

async function main() {
  fs.mkdirSync(path.join(state, 'workers'), { recursive: true });
  fs.writeFileSync(w.handoffFlag(state, w.workerName('party-games#17')), '');
  fs.unlinkSync(settings);
  const hook = () => spawnSync(process.execPath, [path.join(copy, 'claude/queue/worker-usage.js')], {
    input: JSON.stringify({ session_id: 'retry' }), encoding: 'utf8',
    env: { ...process.env, TMPDIR: temp, QUEUE_WORKER: 'party-games#17' },
  });
  assert.notStrictEqual(hook().status, 0);
  assert.strictEqual(fs.existsSync(path.join(temp, 'queue-handoff-retry')), false);
  fs.writeFileSync(settings, JSON.stringify({ repos_dir: repos }));
  const retry = hook();
  assert.strictEqual(retry.status, 0, retry.stderr);
  assert.match(JSON.parse(retry.stdout).hookSpecificOutput.additionalContext, /queue-17\.handoff\.md/);
  fs.unlinkSync(settings);
  assert.throws(() => q.quickCheck({ env: {} }), e => e instanceof q.Refused && e.message.includes('repos_dir unset'));
  assert.throws(() => require(path.join(copy, 'claude/queue/reviews')).agySync('unused', [], {}, { home, base: path.join(state, 'reviews') }),
    e => e instanceof q.Refused && e.message.includes('repos_dir unset'));
  const notices = [];
  const deps = { dir: state, auto: true, live: () => new Set(), ping: text => notices.push(text), send: async () => [], log: () => {}, patience: 0 };
  fs.writeFileSync(path.join(state, 'state.json'), JSON.stringify({ on: true }));
  for (let i = 0; i < 2; i++) {
    const result = await w.start(undefined, deps);
    assert.strictEqual(result.ok, false);
    assert.match(result.text, /settings\.json: repos_dir unset/);
  }
  assert.strictEqual(notices.length, 1);
  assert.match(notices[0], /repos_dir unset/);
  // A bad repos_dir must not stop "queue stop" from recording, or hide findings already stored.
  const stored = { on: true, workers: { 'party-games#17': { name: w.workerName('party-games#17'), findings: [{ title: 'kept', body: '', private: false }] } } };
  fs.writeFileSync(path.join(state, 'state.json'), JSON.stringify(stored));
  const stopped = await w.stop(undefined, deps);
  assert.strictEqual(stopped.ok, true, stopped.text);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8')).workers['party-games#17'].stopped, true);
  assert.match(stopped.text, /leftovers files not read: .*repos_dir unset/);
  const listed = await w.file('party-games#17', undefined, deps);
  assert.match(listed.text, /repos_dir unset[\s\S]*kept/);
  const refused = await w.file('party-games#17', '1', deps);
  assert.strictEqual(refused.ok, false);
  assert.match(refused.text, /repos_dir unset.*could not be read again/);
  assert.strictEqual(notices.length, 1);
  assert.strictEqual(ui.branchOf('party-games#17'), null);
  fs.writeFileSync(path.join(state, 'state.json'), JSON.stringify({ on: true, paused: true }));
  fs.writeFileSync(settings, JSON.stringify({ repos_dir: repos, max_workers: 3 }));
  const server = ui.server({ secret: 'test', dir: state, run: async () => ({ ok: true, text: '' }),
    limits: async () => [], board: async () => [], liveCount: async () => 0 });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const body = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: server.address().port, path: '/' }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode, text }));
    }).on('error', reject));
    assert.strictEqual(body.status, 200);
    assert.match(body.text, /<html/i);
    const data = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: server.address().port,
      path: '/api/state', headers: { Authorization: 'Bearer test' } }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode, text }));
    }).on('error', reject));
    assert.strictEqual(data.status, 200);
    const snapshot = JSON.parse(data.text);
    assert.strictEqual(snapshot.on, true);
    assert.strictEqual(snapshot.paused, true);
    assert.strictEqual(snapshot.settings.repos_dir, repos);
    assert.strictEqual(snapshot.settings.max_workers, 3);
  } finally { server.close(); }
  console.log('relocated copy: ok');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
