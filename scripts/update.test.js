require('../claude/queue/test-home');
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const { main, request, WORKFLOW } = require('./update');
const net = require('net');
const { execFileSync, spawnSync } = require('child_process');
const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'update-test-'));
const home = path.join(tmp, 'home');
fs.mkdirSync(home);
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const sha = 'a'.repeat(40), calls = [], messages = [];
const deps = { home, platform: 'darwin', log: s => messages.push(s), sleep: async () => {},
  run: (cmd, args) => { calls.push([cmd, ...args]); if (cmd === 'gh') return JSON.stringify({ workflow_runs: [] }); throw new Error('unexpected command'); } };
(async () => {
  assert(fs.existsSync(path.join(__dirname, '..', WORKFLOW)), 'CI gate names a workflow that is not there');
  assert.strictEqual(await main(['main'], deps), 1);
  assert.strictEqual(await main([sha.slice(1)], deps), 1);
  assert.strictEqual(await main([sha, '--bad'], deps), 1);
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(await main([sha], deps), 1);
  assert(calls.some(c => c[0] === 'gh'));
  assert(!fs.existsSync(path.join(home, '.claude/queue/live/current')));
  const live = path.join(home, '.claude/queue/live');
  fs.rmSync(live, { recursive: true }); fs.symlinkSync(tmp, live);
  assert.strictEqual(await main([sha], deps), 1);
  // The real page check must reject, never crash or hang: nothing listening, and a server that never answers.
  const silent = net.createServer(() => {});
  await new Promise(done => silent.listen(0, '127.0.0.1', done));
  const { port } = silent.address();
  await assert.rejects(request('t', port), /timeout/);
  silent.close(); silent.unref();
  const closed = net.createServer(); await new Promise(done => closed.listen(0, '127.0.0.1', done));
  const gone = closed.address().port; await new Promise(done => closed.close(done));
  await assert.rejects(request('t', gone), { code: 'ECONNREFUSED' });
  await integration();
  console.log('update: ok');
})().catch(e => { console.error(e); process.exitCode = 1; });

async function integration() {
  const source = path.resolve(__dirname, '..'), repo = path.join(tmp, 'repo'), h = path.join(tmp, 'integration-home');
  fs.mkdirSync(repo); fs.mkdirSync(h);
  for (const name of ['install.sh', 'claude', 'agy', 'codex', 'herdr']) fs.cpSync(path.join(source, name), path.join(repo, name), { recursive: true, filter: p => !/(^\.env|\.dll\.config$|^credentials$|\.key$)/i.test(path.basename(p)) });
  fs.mkdirSync(path.join(repo, 'scripts'));
  fs.writeFileSync(path.join(repo, 'scripts/test.js'), '');
  const stubWorkers = `exports.reposDir=()=>true; exports.liveNames=()=>new Set(JSON.parse(require('fs').readFileSync(require('path').join(process.env.HOME,'workers.json'))));`;
  fs.writeFileSync(path.join(repo, 'claude/queue/workers.js'), stubWorkers);
  fs.writeFileSync(path.join(repo, 'claude/queue/queue.js'), `const fs=require('fs'),p=require('path').join(process.env.HOME,'.claude/queue/state.json'); const s=JSON.parse(fs.readFileSync(p)); s.paused=process.argv[2]==='pause'; fs.writeFileSync(p,JSON.stringify(s));`);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid'); git('add', '.'); git('commit', '-qm', 'baseline');
  const baseline = git('rev-parse', 'HEAD');
  fs.mkdirSync(path.join(h, '.claude/queue'), { recursive: true });
  fs.mkdirSync(path.join(h, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(h, '.config/herdr-app'), { recursive: true });
  fs.copyFileSync(path.join(repo, 'claude/settings.hooks.json'), path.join(h, '.claude/settings.json'));
  fs.writeFileSync(path.join(h, '.claude/queue/state.json'), JSON.stringify({ paused: false, streak: [] }));
  fs.writeFileSync(path.join(h, 'workers.json'), '[]');
  fs.writeFileSync(path.join(h, '.claude/queue/ui-token'), 'test-token');
  const env = { ...process.env, HOME: h, USERPROFILE: h };
  const installed = spawnSync('bash', [path.join(repo, 'install.sh')], { env, encoding: 'utf8' });
  assert.strictEqual(installed.status, 0, installed.stderr);
  fs.appendFileSync(path.join(h, '.claude/CLAUDE.md'), '\nOwner line\n');
  fs.mkdirSync(path.join(repo, 'claude/skills/new-skill'));
  fs.writeFileSync(path.join(repo, 'claude/skills/new-skill/SKILL.md'), 'new');
  git('add', '.'); git('commit', '-qm', 'new skill');
  const next = git('rev-parse', 'HEAD');
  git('checkout', '--detach', baseline);
  let ci = { status: 'completed', conclusion: 'success' }, ghCalls = 0, failTests = false, loaded = true, bootstrapFails = 2;
  const runner = (cmd, args, opts) => {
    if (cmd === 'launchctl') {
      if (args[0] === 'print' && !loaded) throw new Error('not loaded');
      if (args[0] === 'bootout') loaded = false;
      if (args[0] === 'bootstrap') { if (bootstrapFails-- > 0) throw new Error('still unloading'); loaded = true; }
      return '';
    }
    if (cmd === process.execPath && args[0] === '-e' && args[1].includes('.liveNames()')) return fs.readFileSync(path.join(h, 'workers.json'), 'utf8');
    if (cmd === process.execPath && args[0] === 'scripts/test.js' && failTests) throw new Error('staged tests failed');
    if (cmd === 'osascript') return '';
    if (cmd === 'gh') {
      ghCalls++;
      if (args[0] === 'api') return JSON.stringify({ workflow_runs: ci ? [{ path: WORKFLOW, run_number: 1, ...ci }] : [] });
      return execFileSync('git', ['clone', repo, args[3]], { encoding: 'utf8', env });
    }
    return execFileSync(cmd, args, { ...opts, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  };
  const d = { home: h, platform: 'darwin', run: runner, log: s => messages.push(s), sleep: async () => {},
    fetch: async token => { assert.strictEqual(token, 'test-token'); return { status: 200, body: JSON.stringify({ version: path.basename(fs.realpathSync(path.join(h, '.claude/queue/live/current'))) }) }; } };
  for (const bad of [null, { status: 'queued', conclusion: null }, { status: 'completed', conclusion: 'failure' }]) {
    ci = bad; assert.strictEqual(await main([next], d), 1);
    assert(!fs.existsSync(path.join(h, '.claude/queue/live/current')));
  }
  ci = { status: 'completed', conclusion: 'success' };
  failTests = true;
  assert.strictEqual(await main([next], d), 1);
  assert(!fs.existsSync(path.join(h, '.claude/queue/live/current')));
  failTests = false;
  fs.writeFileSync(path.join(h, 'workers.json'), '["q-busy"]');
  assert.strictEqual(await main([next], d), 1);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(h, '.claude/queue/state.json'))).paused, false);
  assert(!fs.existsSync(path.join(h, '.claude/queue/live/current')));
  fs.writeFileSync(path.join(h, 'workers.json'), '[]');
  assert.strictEqual(await main([next], d), 0, messages.join('\n'));
  const live = path.join(h, '.claude/queue/live'), current = path.join(live, 'current');
  assert.strictEqual(fs.realpathSync(current), path.join(live, next));
  assert(fs.readlinkSync(path.join(h, '.claude/hooks')).startsWith(current));
  assert(fs.readlinkSync(path.join(h, '.local/bin/queue')).startsWith(current));
  assert(fs.readlinkSync(path.join(h, '.config/herdr-app/mods/agent-board')).startsWith(current));
  if (process.platform === 'darwin') assert(fs.readlinkSync(path.join(h, '.codex/worker-read.config.toml')).startsWith(current));
  // Everything moved: no link, import or plist still names the checkout.
  const stale = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const file = path.join(dir, e.name);
    if (file.includes('agent-setup-backup') || file.startsWith(live) || file.endsWith('.bak') || e.name === 'agent-setup-links') return [];
    if (e.isDirectory()) return stale(file);
    return (e.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file, 'utf8')).includes(repo + path.sep) ? [file] : [];
  });
  assert.deepStrictEqual(stale(h), []);
  assert(fs.existsSync(path.join(h, '.claude/skills/new-skill')));
  assert(fs.readFileSync(path.join(h, '.gemini/config/AGENTS.md'), 'utf8').includes(path.join(current, 'agy/AGENTS.md')));
  const liveText = fs.readFileSync(path.join(current, 'claude/CLAUDE.md'), 'utf8');
  fs.appendFileSync(path.join(repo, 'claude/CLAUDE.md'), '\ncheckout edit\n');
  assert.strictEqual(fs.readFileSync(path.join(current, 'claude/CLAUDE.md'), 'utf8'), liveText);
  assert(fs.readFileSync(path.join(h, '.claude/CLAUDE.md'), 'utf8').includes('Owner line'));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(h, '.claude/queue/state.json'))).paused, false);
  const ghBefore = ghCalls;
  const queueState = path.join(h, '.claude/queue/state.json');
  fs.writeFileSync(queueState, JSON.stringify({ paused: true, streak: [] }));
  assert.strictEqual(await main(['rollback'], d), 0, messages.join('\n'));
  assert.strictEqual(JSON.parse(fs.readFileSync(queueState)).paused, true);
  fs.writeFileSync(queueState, JSON.stringify({ paused: false, streak: [] }));
  assert.strictEqual(ghCalls, ghBefore);
  assert.strictEqual(fs.realpathSync(current), path.join(live, baseline));
  assert.throws(() => fs.lstatSync(path.join(h, '.claude/skills/new-skill')), { code: 'ENOENT' });
  const ghBeforeFailure = ghCalls;
  assert.strictEqual(await main([next, '--fail-check'], d), 1, messages.join('\n'));
  assert.strictEqual(ghCalls - ghBeforeFailure, 2);
  assert.strictEqual(fs.realpathSync(current), path.join(live, baseline));
  assert.strictEqual(await main([next], d), 0, messages.join('\n'));
  assert.notStrictEqual(spawnSync('bash', [path.join(repo, 'install.sh')], { env, encoding: 'utf8' }).status, 0);
  const journalFile = path.join(live, 'state.json'), journal = JSON.parse(fs.readFileSync(journalFile));
  Object.assign(journal, { previous: baseline, target: next, recover: baseline, inProgress: true, pausedByUpdate: true });
  fs.writeFileSync(journalFile, JSON.stringify(journal));
  fs.writeFileSync(queueState, JSON.stringify({ paused: true, streak: [] }));
  assert.strictEqual(await main(['rollback'], d), 0, messages.join('\n'));
  assert.strictEqual(fs.realpathSync(current), path.join(live, baseline));
  assert.strictEqual(JSON.parse(fs.readFileSync(queueState)).paused, false);
  Object.assign(journal, { previous: baseline, target: next, recover: baseline, inProgress: true, pausedByUpdate: true });
  fs.writeFileSync(journalFile, JSON.stringify(journal));
  fs.writeFileSync(queueState, JSON.stringify({ paused: true, streak: [] }));
  assert.strictEqual(await main(['rollback'], d), 0, messages.join('\n'));
  assert.strictEqual(fs.realpathSync(current), path.join(live, baseline));
  assert.strictEqual(JSON.parse(fs.readFileSync(queueState)).paused, false);
  // A failed update leaves "rollback" pointing where it did before, never at the version that failed.
  fs.writeFileSync(queueState, JSON.stringify({ paused: false, streak: [] }));
  assert.strictEqual(await main([next], d), 0, messages.join('\n'));
  fs.writeFileSync(path.join(repo, 'agy/third'), '');
  git('checkout', 'main'); git('add', 'agy/third'); git('commit', '-qm', 'third');
  const third = git('rev-parse', 'HEAD');
  git('checkout', '--detach', baseline);
  assert.strictEqual(await main([third, '--fail-check'], d), 1);
  assert.strictEqual(fs.realpathSync(current), path.join(live, next));
  assert.strictEqual(JSON.parse(fs.readFileSync(journalFile)).previous, baseline);
  // A current copy whose queue code is broken can still be rolled back.
  fs.writeFileSync(path.join(current, 'claude/queue/workers.js'), 'syntax error(');
  fs.writeFileSync(path.join(current, 'claude/queue/queue.js'), 'syntax error(');
  assert.strictEqual(await main(['rollback'], d), 0, messages.join('\n'));
  assert.strictEqual(fs.realpathSync(current), path.join(live, baseline));
  // A rollback cut short is finished by running it again, not undone.
  Object.assign(journal, { previous: next, target: baseline, recover: baseline, inProgress: true, pausedByUpdate: false });
  fs.writeFileSync(journalFile, JSON.stringify(journal));
  assert.strictEqual(await main(['rollback'], d), 0, messages.join('\n'));
  assert.strictEqual(fs.realpathSync(current), path.join(live, baseline));
  // The live test in the PR: update, deliberate failure with a third commit, rollback, update again.
  fs.writeFileSync(path.join(current, 'claude/queue/workers.js'), stubWorkers);
  assert.strictEqual(await main([next], d), 0, messages.join('\n'));
  assert.strictEqual(await main([third, '--fail-check'], d), 1);
  assert.strictEqual(fs.realpathSync(current), path.join(live, next));
  assert.strictEqual(await main(['rollback'], d), 0, messages.join('\n'));
  assert.strictEqual(fs.realpathSync(current), path.join(live, baseline));
  assert.strictEqual(await main([next], d), 0, messages.join('\n'));
  // A rollback whose page check fails stays where it was going, paused, and finishes when run again.
  const dead = { ...d, fetch: async () => { throw new Error('refused'); } };
  fs.writeFileSync(path.join(current, 'scripts/update.js'), '');
  const newUi = path.join(live, baseline, 'claude/queue/ui.js'), ui = fs.readFileSync(newUi, 'utf8');
  assert(ui.includes('/api/version'));
  assert.strictEqual(await main(['rollback'], dead), 1);
  assert.strictEqual(fs.realpathSync(current), path.join(live, baseline));
  assert.strictEqual(JSON.parse(fs.readFileSync(queueState)).paused, true);
  assert.strictEqual(await main(['rollback'], d), 0, messages.join('\n'));
  assert.strictEqual(fs.realpathSync(current), path.join(live, baseline));
  assert.strictEqual(JSON.parse(fs.readFileSync(queueState)).paused, false);
  // The stable copy updates itself without emptying itself.
  const stable = path.join(live, 'update.js');
  fs.copyFileSync(path.join(__dirname, 'update.js'), stable);
  assert.strictEqual(await require(stable).main([next], d), 0, messages.join('\n'));
  assert(fs.statSync(stable).size > 1000);
  // Stopped while it waited: the run again really switches, and a pause made since is left alone.
  const stopped = JSON.parse(fs.readFileSync(journalFile));
  delete stopped.target; delete stopped.previous;
  Object.assign(stopped, { inProgress: false, pausedByUpdate: true });
  fs.writeFileSync(journalFile, JSON.stringify(stopped));
  fs.writeFileSync(queueState, JSON.stringify({ paused: true, streak: [] }));
  const where = path.basename(fs.realpathSync(current)), switches = messages.length;
  assert.strictEqual(await main([where], d), 0, messages.join('\n'));
  assert(messages.slice(switches).includes(`Updated to ${where}`));
  assert.strictEqual(JSON.parse(fs.readFileSync(queueState)).paused, true);
  fs.writeFileSync(queueState, JSON.stringify({ paused: false, streak: [] }));
  const finalJournal = JSON.parse(fs.readFileSync(journalFile));
  finalJournal.previous = [next, baseline, third].find(s => s !== path.basename(fs.realpathSync(current)) && fs.existsSync(path.join(live, s))); assert(finalJournal.previous); fs.writeFileSync(journalFile, JSON.stringify(finalJournal));
  fs.writeFileSync(queueState, JSON.stringify({ paused: false, streak: ['a', 'b', 'c'] }));
  assert.strictEqual(await main(['rollback'], d), 0, messages.join('\n'));
  assert.strictEqual(JSON.parse(fs.readFileSync(queueState)).paused, true);
  await cleanup({ h, d, live, current, queueState, journalFile, baseline, next, third });
}

// Old copies are removed after a successful update, and nothing else ever is.
async function cleanup({ h, d, live, current, queueState, journalFile, baseline, next, third }) {
  const idleState = () => fs.writeFileSync(queueState, JSON.stringify({ paused: false, streak: [] }));
  const outside = path.join(tmp, 'outside'), sentinel = path.join(outside, 'sentinel');
  fs.mkdirSync(outside); fs.writeFileSync(sentinel, 'keep');
  const stale = ['1'.repeat(40), '2'.repeat(40) + '.new', '3'.repeat(40) + '.baseline.new'];
  const others = ['4'.repeat(39), '5'.repeat(41), 'A'.repeat(40), '6'.repeat(40) + '.old', 'notes'];
  const links = ['7'.repeat(40), '8'.repeat(40) + '.new'], plain = '9'.repeat(40);
  const plant = () => {
    for (const name of [...stale, ...others]) fs.mkdirSync(path.join(live, name), { recursive: true });
    for (const name of links) if (!fs.existsSync(path.join(live, name))) fs.symlinkSync(outside, path.join(live, name));
    fs.writeFileSync(path.join(live, plain), '');
    const inner = path.join(live, stale[0], 'link');
    if (!fs.existsSync(inner)) fs.symlinkSync(outside, inner);
  };
  const there = name => fs.existsSync(path.join(live, name));
  const kept = () => { for (const name of stale) assert(there(name), name); };
  const at = () => path.basename(fs.realpathSync(current));
  idleState(); plant();
  const first = at(), [a, b] = [next, third, baseline].filter(s => s !== first);
  // A failed update, before or after the switch, removes nothing.
  assert.strictEqual(await main([a, '--fail-check'], d), 1);
  kept();
  assert.strictEqual(await main([a], { ...d, run: (cmd, args, opts) => cmd === 'gh' ? '{"workflow_runs":[]}' : d.run(cmd, args, opts) }), 1);
  kept();
  // A worker that appears once the switch is made: the update succeeds and everything stays.
  const workers = path.join(h, 'workers.json');
  const late = { ...d, fetch: async token => { fs.writeFileSync(workers, '["q-late"]'); return d.fetch(token); } };
  assert.strictEqual(await main([a], late), 0, messages.join('\n'));
  kept(); fs.writeFileSync(workers, '[]');
  // A copy that cannot be removed does not fail the update or stop the others.
  const stuck = path.join(live, '0'.repeat(40), 'stuck');
  fs.mkdirSync(stuck, { recursive: true }); fs.writeFileSync(path.join(stuck, 'file'), ''); fs.chmodSync(stuck, 0o500);
  const start = messages.length;
  assert.strictEqual(await main([b], d), 0, messages.join('\n'));
  if (process.getuid && process.getuid()) assert(messages.slice(start).some(m => m.startsWith(`Could not remove old copy ${'0'.repeat(40)}`)));
  if (fs.existsSync(stuck)) fs.chmodSync(stuck, 0o700); // root removes it anyway
  assert.strictEqual(JSON.parse(fs.readFileSync(queueState)).paused, false);
  for (const name of stale) assert(!there(name), name);
  for (const name of [a, b, ...others, ...links, plain]) assert(there(name), name);
  assert(!there(first));
  assert.strictEqual(fs.readFileSync(sentinel, 'utf8'), 'keep');
  assert.strictEqual(JSON.parse(fs.readFileSync(journalFile)).previous, a);
  // Rollback still has its copy, and removes nothing.
  plant();
  assert.strictEqual(await main(['rollback'], d), 0, messages.join('\n'));
  assert.strictEqual(at(), a); kept();
  // No rollback copy other than the current one (an interrupted first switch): nothing is removed.
  const journal = JSON.parse(fs.readFileSync(journalFile));
  delete journal.target;
  fs.writeFileSync(journalFile, JSON.stringify(journal));
  assert.strictEqual(await main([a], d), 0, messages.join('\n'));
  kept(); assert(there(b));
  // An old copy with edits, or with a process running from it, stays until that ends.
  const edited = at(), [x, y] = [next, third, baseline].filter(s => s !== edited);
  fs.writeFileSync(path.join(live, edited, 'local-edit'), 'mine');
  assert.strictEqual(await main([x], d), 0, messages.join('\n'));
  assert.strictEqual(await main([y], d), 0, messages.join('\n'));
  assert(there(edited) && messages.includes(`Kept old copy ${edited}: it has local changes`));
  const busy = { ...d, run: (cmd, args, opts) => cmd === 'ps' ? `node ${path.join(fs.realpathSync(live), stale[0], 'claude/queue/queue.js')} automerge\n` : d.run(cmd, args, opts) };
  plant();
  assert.strictEqual(await main([x], busy), 0, messages.join('\n'));
  assert(there(stale[0]) && !there(stale[1]));

  // Replacing a non-current copy preserves each local edit, even with untracked files hidden in Git config.
  const gitEnv = { ...process.env, HOME: h, USERPROFILE: h };
  execFileSync('git', ['config', '--global', 'status.showUntrackedFiles', 'no'], { env: gitEnv });
  const dest = path.join(live, y), edit = path.join(dest, 'local-edit');
  const keptCopies = () => fs.readdirSync(live).filter(name => name.startsWith(`${y}.kept-`));
  const savedEdit = (name, expected) => assert.strictEqual(fs.readFileSync(path.join(live, name, 'local-edit'), 'utf8'), expected);
  const saved = [];
  for (const contents of ['first edit', 'second edit']) {
    assert.strictEqual(at(), x);
    fs.writeFileSync(edit, contents);
    const start = messages.length;
    assert.strictEqual(await main([y], d), 0, messages.join('\n'));
    const added = keptCopies().filter(name => !saved.includes(name));
    assert.strictEqual(added.length, 1, 'replacement must save the edited copy');
    saved.push(added[0]);
    savedEdit(added[0], contents);
    assert(messages.slice(start).some(message => message.includes(added[0])));
    assert.strictEqual(at(), y);
    assert.strictEqual(execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: dest, env: gitEnv, encoding: 'utf8' }), '');
    assert.strictEqual(await main(['rollback'], d), 0, messages.join('\n'));
  }
  savedEdit(saved[0], 'first edit');
  savedEdit(saved[1], 'second edit');
  assert.strictEqual(fs.readFileSync(path.join(live, edited, 'local-edit'), 'utf8'), 'mine');

  // A status failure preserves the old copy and still installs the staged one.
  const unchecked = { ...d, run: (cmd, args, opts) => {
    if (cmd === 'git' && args[0] === 'status' && opts.cwd === dest) throw new Error('cannot check copy status');
    return d.run(cmd, args, opts);
  } };
  const startUnchecked = messages.length;
  assert.strictEqual(await main([y], unchecked), 0, messages.join('\n'));
  assert.strictEqual(at(), y);
  const uncheckedCopies = keptCopies().filter(name => !saved.includes(name));
  assert.strictEqual(uncheckedCopies.length, 1, 'replacement must save the copy when status fails');
  assert(messages.slice(startUnchecked).some(message => message.includes(uncheckedCopies[0])));

  assert.strictEqual(await main([x], d), 0, messages.join('\n'));
  assert.deepStrictEqual(keptCopies().sort(), [...saved, ...uncheckedCopies].sort());
  savedEdit(saved[0], 'first edit');
  savedEdit(saved[1], 'second edit');
  assert.strictEqual(fs.readFileSync(path.join(live, edited, 'local-edit'), 'utf8'), 'mine');
  // Stashed work leaves the status clean: it is kept too.
  const stashed = path.join(live, y);
  fs.appendFileSync(path.join(stashed, 'install.sh'), '# mine\n');
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'stash'], { cwd: stashed, env: gitEnv });
  assert.strictEqual(await main([next === y ? third : next], d), 0, messages.join('\n'));
  assert.strictEqual(await main([x], d), 0, messages.join('\n'));
  assert(there(y) && messages.includes(`Kept old copy ${y}: it has local changes`));
}
