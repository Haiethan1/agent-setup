require('./test-home');
// node claude/queue/ui.test.js. Never runs the real queue CLI or touches ~/.claude/queue.
const assert = require('assert');
const { execFileSync, spawn, spawnSync } = require('child_process');
const fs = require('fs'), http = require('http'), os = require('os'), path = require('path');
const ui = require('./ui');
const w = require('./workers');

const listen = (s, host) => new Promise(r => s.listen(0, host, () => r(s.address().port)));

// Async, so a server in this process can answer while the sandboxed program connects.
const runs = (sb, args) => new Promise(done => {
  const child = sb ? spawn('/usr/bin/sandbox-exec', ['-p', sb, ...args]) : spawn(args[0], args.slice(1));
  child.on('close', done);
});
const node = code => [process.execPath, '-e', code];

async function main() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'queue-ui-')));
  const dir = path.join(home, '.claude', 'queue');
  const file = w.uiToken(home);
  const secret = ui.token(file);
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.strictEqual(ui.token(file), secret, 'kept across restarts');

  const ran = [];
  let limitReads = 0;
  const readings = [
    { name: 'Claude', window: '5-hour', used: 12, resetsAt: 2000000000000, old: true },
    { name: 'Claude', window: 'weekly', used: 99, resetsAt: 2000000000000, old: true },
    { name: 'Codex', error: 'unavailable' },
    { name: 'Gemini', window: 'weekly', used: 34, resetsAt: 2000000000000, old: false },
  ];
  const limits = async () => { limitReads++; return readings; };
  const app = ui.server({ secret, dir, board: () => [], run: async args => { ran.push(args); return { ok: true, text: 'fake' }; }, rows: () => [{ key: 'party-games#1' }], limits, liveCount: () => 0 });
  const port = await listen(app, '127.0.0.1');
  const call = async (url, { auth, args, body } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { method: args || body ? 'POST' : 'GET', headers: auth ? { authorization: auth } : {}, body: body ?? (args && JSON.stringify({ args })) });
    return { code: res.status, headers: res.headers, text: await res.text() };
  };
  const good = `Bearer ${secret}`;

  // Owner only: nothing is read or run without the token.
  for (const auth of [undefined, 'Bearer wrong', secret, `Bearer ${secret}x`]) {
    assert.strictEqual((await call('/api/state', { auth })).code, 401);
    assert.strictEqual((await call('/api/command', { auth, args: ['stop'] })).code, 401);
  }
  assert.strictEqual((await call(`/api/state?token=${secret}`)).code, 401);
  assert.deepStrictEqual(ran, []);
  assert.strictEqual(limitReads, 0);

  const page = await call('/');
  assert.strictEqual(page.code, 200);
  assert.ok(!page.text.includes(secret) && !page.text.includes('NONCE'));
  assert.ok(page.headers.get('content-security-policy').startsWith("default-src 'none'"));

  // Board labels and the issue panel's fallback agree on the main-branch state.
  assert.ok(page.text.includes("merged:'Not in main yet','included in main':'Included in main'"));
  assert.ok(page.text.includes("['included in main','Included in main']"));
  assert.ok(page.text.includes(' · last merge into main: '));
  assert.ok(page.text.includes("r.lastRelease?new Date(r.lastRelease).toLocaleDateString():'never'"));

  assert.strictEqual((await call('/api/version')).code, 401);
  const version = JSON.parse((await call('/api/version', { auth: good })).text).version;
  assert.strictEqual(version, /^[a-f0-9]{40}$/.test(path.basename(path.resolve(__dirname, '../..'))) ? path.basename(path.resolve(__dirname, '../..')) : null);
  const state = JSON.parse((await call('/api/state', { auth: good })).text);
  assert.strictEqual(state.version, version);
  assert.deepStrictEqual([state.local, state.on, state.paused, state.status.text, state.workers[0].key], [true, false, false, 'fake', 'party-games#1']);
  assert.ok(state.settings.max_workers);
  assert.deepStrictEqual(state.limits, readings);
  assert.match(state.limitGate, /Claude weekly usage is 99%/);
  await call('/api/state?fresh', { auth: good });
  assert.strictEqual(limitReads, 2);
  assert.deepStrictEqual(ran, [['status']]);

  // Only the page's own commands.
  ran.length = 0;
  for (const args of [['merge', 'party-games#1'], ['worker', 'party-games#1'], ['add', '/tmp/x'], ['undo', 'party-games#1'], ['tick'], ['start', '--fresh'],
    ['start', 'other#1'], ['start', 'party-games#1;id'], ['pause', 'x'], ['set', 'max_workers', '9'], ['set', '__proto__', 'permissions', 'skip'], ['start', 1], 'start', []])
    assert.strictEqual((await call('/api/command', { auth: good, args })).code, 400, JSON.stringify(args));
  assert.strictEqual((await call('/api/command', { auth: good, body: 'x'.repeat(2000) })).code, 413);
  assert.deepStrictEqual(ran, []);
  const controls = [['start'], ['start', 'party-games#1'], ['stop'], ['stop', 'ValorantApp#2'], ['pause'], ['resume'],
    ['set', 'max_workers', '2'], ['set', 'party-games', 'permissions', 'auto'], ['set', 'weekly_stop', '95', '--until-reset']];
  for (const args of controls) assert.strictEqual((await call('/api/command', { auth: good, args })).code, 200, JSON.stringify(args));
  assert.deepStrictEqual(ran, controls);
  app.closeAllConnections();
  app.close();

  // The 5-hour window is named too. Only the queue's own terminals count, by the rule the queue uses.
  assert.deepStrictEqual(w.slotNames(new Set(['q-a-1', 'notes'])), ['q-a-1']);
  const busy = ui.server({ secret, dir, board: () => [], run: async () => ({ ok: true, text: '' }), rows: () => [],
    limits: () => [{ name: 'Claude', window: '5-hour', used: 73, resetsAt: 2000000000000 }], liveCount: () => 2 });
  const busyPort = await listen(busy, '127.0.0.1');
  const waiting = await (await fetch(`http://127.0.0.1:${busyPort}/api/state`, { headers: { authorization: good } })).json();
  assert.match(waiting.limitGate, /New issues wait: Claude 5-hour usage is 73% and 2 worker/);
  busy.closeAllConnections();
  busy.close();

  // A slow limits read cannot hold up the stop command.
  let finishLimits, startedLimits;
  const started = new Promise(resolve => { startedLimits = resolve; });
  let finishBoard, boardReads = 0;
  const slow = ui.server({ secret, dir, board: () => { boardReads++; return new Promise(resolve => { finishBoard = resolve; }); }, run: async () => ({ ok: true, text: 'stopped' }), rows: () => [],
    limits: () => new Promise(resolve => { finishLimits = resolve; startedLimits(); }), liveCount: () => 0 });
  const slowPort = await listen(slow, '127.0.0.1');
  const slowState = fetch(`http://127.0.0.1:${slowPort}/api/state`, { headers: { authorization: good }, signal: AbortSignal.timeout(1000) });
  await started;
  const firstSlow = await (await slowState).json();
  assert.strictEqual(firstSlow.limits, null);
  assert.deepStrictEqual([firstSlow.board, firstSlow.reading], [null, true]);
  await fetch(`http://127.0.0.1:${slowPort}/api/state?fresh`, { headers: { authorization: good } });
  assert.strictEqual((await (await fetch(`http://127.0.0.1:${slowPort}/api/state`, { headers: { authorization: good } })).json()).limits, null);
  const stopped = await fetch(`http://127.0.0.1:${slowPort}/api/command`, { method: 'POST',
    headers: { authorization: good }, body: JSON.stringify({ args: ['stop'] }), signal: AbortSignal.timeout(1000) });
  assert.strictEqual((await stopped.json()).text, 'stopped');
  finishBoard([]);
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(boardReads, 2);
  finishBoard([]);
  finishLimits([]);
  slow.closeAllConnections();
  slow.close();

  let attempts = 0;
  const retry = ui.server({ secret, dir, board: () => { throw new Error('board offline'); }, run: async () => ({ text: '' }), rows: () => [], liveCount: () => 0,
    limits: () => { if (++attempts === 1) throw new Error('offline'); return [{ name: 'Claude', window: 'weekly', used: 85, resetsAt: 2000000000000 }]; } });
  const retryPort = await listen(retry, '127.0.0.1');
  const getRetry = async suffix => (await fetch(`http://127.0.0.1:${retryPort}/api/state${suffix}`, { headers: { authorization: good } })).json();
  assert.match((await getRetry('')).limits[0].error, /offline/);
  await getRetry('');
  assert.match(JSON.stringify((await getRetry('')).board), /board offline/);
  assert.strictEqual(attempts, 1); // a failed reading is kept for a while too
  assert.match((await getRetry('?fresh')).limitGate, /only gemini-best and urgent issues start/);
  assert.strictEqual(attempts, 2);
  retry.closeAllConnections();
  retry.close();

  // A reset that has passed holds nothing back, a reading that is not a list is an error, and workers are counted once in 10 seconds.
  let counts = 0, reading = [{ name: 'Claude', window: '5-hour', used: 95, resetsAt: Date.now() - 1000 }];
  const past = ui.server({ secret, dir, board: () => [], run: async () => ({ text: '' }), rows: () => [], liveCount: () => { counts++; return 0; }, limits: () => reading });
  const pastPort = await listen(past, '127.0.0.1');
  const getPast = async suffix => (await fetch(`http://127.0.0.1:${pastPort}/api/state${suffix}`, { headers: { authorization: good } })).json();
  assert.strictEqual((await getPast('')).limitGate, null);
  reading = null;
  await getPast('?fresh');
  const broken = await getPast('');
  assert.ok(broken.limits[0].error && !broken.reading);
  assert.strictEqual(counts, 1);
  past.closeAllConnections();
  past.close();

  const unknown = ui.server({ secret, dir, board: () => [], run: async () => ({ text: '' }), rows: () => [], liveCount: () => { throw new Error('offline'); },
    limits: () => [{ name: 'Claude', window: '5-hour', used: 73, resetsAt: 2000000000000 }] });
  const unknownPort = await listen(unknown, '127.0.0.1');
  const unknownState = await (await fetch(`http://127.0.0.1:${unknownPort}/api/state`, { headers: { authorization: good } })).json();
  assert.match(unknownState.limitGate, /unknown.*running workers/i);
  unknown.closeAllConnections();
  unknown.close();

  // Without fake rows they are read in a thread; with no workers that asks GitHub nothing.
  const real = ui.server({ secret, dir, board: () => [], run: async () => ({ ok: true, text: '' }), limits });
  const at2 = await listen(real, '127.0.0.1');
  const answer = await (await fetch(`http://127.0.0.1:${at2}/api/state`, { headers: { authorization: good } })).json();
  assert.deepStrictEqual(answer.workers, []);
  real.closeAllConnections();
  real.close();

  // A worker's SIGUSR1 opens no debugger.
  const child = spawn(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, 'ui'))}); console.log('up'); setTimeout(() => {}, 1500)`]);
  let said = '';
  child.stderr.on('data', d => { said += d; });
  child.stdout.once('data', () => child.kill('SIGUSR1'));
  assert.strictEqual(await new Promise(r => child.on('close', r)), 0);
  assert.ok(!said.includes('Debugger'), said);

  // Nor can a worker use a debugger that is already open (9229 may be in use, which tests the same).
  const debug = http.createServer();
  await new Promise(r => debug.once('error', r).listen(9229, '127.0.0.1', r));
  const attach = node(`require('net').connect(9229, '127.0.0.1').on('connect', () => process.exit(0)).on('error', e => process.exit(e.code === 'EPERM' ? 3 : 1))`);
  assert.strictEqual(await runs(null, attach), 0, 'control: 9229');
  assert.strictEqual(await runs(w.profile({ home, repos: home }), attach), 3, 'reached a debugger');
  debug.close();

  // Nor read what the owner copied. The ruler pasteboard, so the clipboard is left alone.
  const has = ['/bin/sh', '-c', '/usr/bin/pbpaste -pboard ruler | /usr/bin/grep -q queue-ui-test'];
  assert.strictEqual(await runs(null, ['/bin/sh', '-c', 'printf queue-ui-test | /usr/bin/pbcopy -pboard ruler']), 0);
  assert.strictEqual(await runs(null, has), 0, 'control: pasteboard');
  assert.strictEqual(await runs(w.profile({ home, repos: home }), has), 1, 'read the pasteboard');
  await runs(null, ['/bin/sh', '-c', "printf '' | /usr/bin/pbcopy -pboard ruler"]);

  // Workers cannot reach it, answer in its place, or read the token.
  assert.ok(w.profile({ home, repos: home }).includes(`(deny network-outbound (remote tcp "*:${w.UI_PORT}"))`));
  const other = http.createServer();
  const taken = await listen(other, '0.0.0.0');
  const sb = w.profile({ home, repos: home, uiPort: taken });
  const hosts = ['127.0.0.1', 'localhost', ...Object.values(os.networkInterfaces()).flat().filter(i => i.family === 'IPv4' && !i.internal).map(i => i.address)];
  for (const host of hosts) {
    const connect = node(`require('net').connect(${taken}, '${host}').on('connect', () => process.exit(0)).on('error', () => process.exit(1))`);
    assert.strictEqual(await runs(null, connect), 0, `control: ${host}`);
    assert.strictEqual(await runs(sb, connect), 1, `reached ${host}`);
  }
  await new Promise(r => other.close(r));
  for (const host of ['127.0.0.1', '0.0.0.0', '::']) {
    const bind = node(`require('net').createServer().on('error', () => process.exit(1)).listen(${taken}, '${host}', () => process.exit(0))`);
    assert.strictEqual(await runs(null, bind), 0, `control: ${host}`);
    assert.strictEqual(await runs(sb, bind), 1, `bound ${host}`);
  }
  const link = path.join(home, 'link');
  assert.strictEqual(await runs(null, ['/bin/cat', file]), 0);
  for (const args of [['/bin/cat', file], ['/bin/cat', path.join(dir, 'UI-TOKEN')], ['/bin/ln', file, link], ['/bin/cp', file, link], ['/bin/mv', dir, `${dir}2`], ['/bin/rm', file]])
    assert.notStrictEqual(await runs(sb, args), 0, args.join(' '));
  assert.ok(w.workerSettings(w.guarded({ home, repos: home }), home).permissions.deny.includes(`Read(/${file})`), "Claude's file tools");

  // It does not start beside a worker whose sandbox predates it.
  fs.mkdirSync(path.join(dir, 'workers'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'workers', 'q-a-1.sb'), sb);
  fs.writeFileSync(path.join(dir, 'workers', 'q-a-2.sb'), '(version 1)');
  assert.deepStrictEqual(ui.oldWorkers(['q-a-1', 'q-a-2', 'q-a-3', 'mine'], dir, taken), ['q-a-2', 'q-a-3']);

  // The branch is read as files, and a pipe planted there does not hang it.
  const tree = path.join(home, 'queue-7');
  fs.mkdirSync(path.join(tree, 'git'), { recursive: true });
  fs.writeFileSync(path.join(tree, '.git'), 'gitdir: git\n');
  const ref = path.join(tree, 'git', 'HEAD');
  fs.writeFileSync(ref, 'ref: refs/heads/1-x\n');
  assert.strictEqual(ui.branchOf('party-games#7', home), '1-x');
  fs.rmSync(ref);
  require('child_process').execFileSync('/usr/bin/mkfifo', [ref]);
  assert.strictEqual(ui.branchOf('party-games#7', home), null);

  // problem(): why the posted reviews of a head are not all ok.
  {
    const { problem } = ui;
    const head = 'abc1234ffff';
    const rev = (who, sha, verdict, mine = true) =>
      ({ viewerDidAuthor: mine, body: `## Automated review (${who})\n\nCommit ${sha}\n\nVERDICT: ${verdict}\n\nfooter` });
    const c = rev('Claude sonnet', 'abc1234', 'ok'), g = rev('Gemini', 'abc1234', 'ok');

    assert.strictEqual(problem([c, g], head), null);
    assert.match(problem([c, { ...g, includesCreatedEdit: true }], head), /edited/);
    assert.match(problem([c, g, { viewerDidAuthor: true, includesCreatedEdit: true, body: 'heading removed' }], head), /edited/);
    assert.strictEqual(problem([c, g, { viewerDidAuthor: false, includesCreatedEdit: true, body: 'x' }], head), null);
    assert.match(problem([c], head), /Gemini/);                                        // one review only
    assert.match(problem([c, rev('Gemini', '999999f', 'ok')], head), /Gemini/);        // reviewed an older commit
    assert.match(problem([c, g, rev('Gemini', 'abc1234', 'changes needed')], head), /Gemini/); // latest wins
    assert.match(problem([c, rev('Gemini', 'abc1234', 'ok', false)], head), /Gemini/); // someone else's comment
  }

  // Stages.
  const head = 'abcdef1234';
  const review = (who, verdict) => ({ viewerDidAuthor: true, body: `## Automated review (${who})\n${head.slice(0, 7)}\nVERDICT: ${verdict}` });
  const pr = comments => ({ state: 'OPEN', headRefOid: head, comments });
  const at = (facts, record = {}) => ui.stage(record, { live: true, ...facts });
  assert.strictEqual(at({}), 'reading the issue');
  assert.strictEqual(at({ branch: '1-x' }), 'developing');
  assert.strictEqual(at({ pr: pr([]) }), 'PR open, in review');
  assert.strictEqual(at({ pr: pr([review('Claude', 'changes needed')]) }), 'fixing review findings');
  assert.strictEqual(at({ pr: pr([review('Claude', 'ok'), review('Gemini', 'ok')]) }), 'PR open, review ok');
  assert.strictEqual(at({ pr: pr([review('Codex', 'ok')]) }), 'PR open, review ok');
  assert.strictEqual(at({ pr: pr([review('Codex', 'changes needed')]) }), 'fixing review findings');
  assert.strictEqual(at({ pr: pr([]) }), 'PR open, in review');
  assert.strictEqual(at({ live: false }), 'no terminal');
  assert.strictEqual(at({}, { finished: true }), 'finished: ready or blocked, see the issue');

  const rows = ui.workerRows({ workers: { 'party-games#1': { name: 'q-party-games-1' }, 'party-games#2': { name: 'gone', finished: true } } },
    { live: () => new Map([['q-party-games-1', 'working']]), login: () => { throw new Error('no login'); }, branch: () => '1-x' });
  assert.deepStrictEqual(rows.map(r => [r.key, r.stage, r.error]), [['party-games#1', 'developing', 'no login']]);

  // LaunchAgent plists generated by install.sh (run in a temp HOME; never calls launchctl). plutil is macOS only.
  if (process.platform === 'darwin') {
    const installer = fs.readFileSync(path.join(__dirname, '..', '..', 'install.sh'), 'utf8');
    const start = installer.indexOf("# The queue's timer");
    const end = installer.indexOf("# Codex's permission profiles");
    assert.ok(start > 0 && end > start, 'launchd block in install.sh');
    const fakeRepo = path.join(home, 'agent&setup');
    const ranInstall = spawnSync('/bin/bash', ['-c', `set -eu\nrepo="$1"\n${installer.slice(start, end)}`, 'bash', fakeRepo],
      { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    assert.strictEqual(ranInstall.status, 0, ranInstall.stderr);
    const timerPlist = path.join(home, 'Library', 'LaunchAgents', 'com.agent-setup.queue.plist');
    const uiPlist = path.join(home, 'Library', 'LaunchAgents', 'com.agent-setup.queue-ui.plist');
    assert.ok(ranInstall.stdout.includes(`launchctl bootstrap gui/`));
    assert.ok(ranInstall.stdout.includes(uiPlist));
    execFileSync('/usr/bin/plutil', ['-lint', timerPlist, uiPlist]);
    const readPlist = p => JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', p], { encoding: 'utf8' }));
    const timer = readPlist(timerPlist), uiAgent = readPlist(uiPlist);
    assert.strictEqual(uiAgent.Label, 'com.agent-setup.queue-ui');
    assert.deepStrictEqual(uiAgent.ProgramArguments, [timer.ProgramArguments[0], path.join(fakeRepo, 'claude', 'queue', 'ui.js'), '--lan']);
    assert.deepStrictEqual(uiAgent.EnvironmentVariables, timer.EnvironmentVariables);
    assert.strictEqual(uiAgent.RunAtLoad, true);
    assert.strictEqual(uiAgent.KeepAlive, true);
    assert.ok(Number.isInteger(uiAgent.ThrottleInterval) && uiAgent.ThrottleInterval >= 10);
    assert.strictEqual(uiAgent.StandardOutPath, '/dev/null');
    assert.strictEqual(uiAgent.StandardErrorPath, path.join(path.dirname(timer.StandardErrorPath), 'ui.err'));
  }

  fs.rmSync(home, { recursive: true, force: true });
  console.log('ok');
}

main().catch(e => { console.error(e); process.exit(1); });
