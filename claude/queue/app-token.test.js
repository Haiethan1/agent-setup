require('./test-home');
const assert = require('assert');
const crypto = require('crypto'), fs = require('fs'), path = require('path');
const { spawn, spawnSync } = require('child_process');
const app = require('./app-token'), q = require('./queue'), w = require('./workers');
const review = require('../skills/review-pr/review');
const { redact } = require('./issue-log');
const home = process.env.HOME, state = path.join(home, 'state');
const keyDir = path.join(home, '.ssh');
fs.mkdirSync(keyDir, { recursive: true });
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
fs.writeFileSync(path.join(keyDir, 'agent-app.pem'), key);
fs.mkdirSync(state);
const repo = 'party-games', now = Date.parse('2026-01-01T00:00:00Z');
const token = n => `ghs_test.token-${n}.abcdefghijklmnopqrstuvwxyz`;
const response = data => ({ ok: true, json: async () => data });
const only = [{ full_name: `Haiethan1/${repo}` }];
const fakeFetch = (n, clock, calls = []) => async (url, options) => {
  calls.push({ url, options });
  return response(url.endsWith('/installation') ? { id: 123 } : { token: token(n), expires_at: new Date(clock + 3600000).toISOString(), repositories: only });
};
const ghAvailable = spawnSync('gh', ['--version'], { stdio: 'ignore' }).status === 0;
const cleanEnv = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' };
function checkGh(dir, expected) {
  if (!ghAvailable) return;
  const env = { ...cleanEnv, GH_CONFIG_DIR: dir };
  const call = (args, input) => spawnSync('gh', args, { env, input, encoding: 'utf8' });
  const auth = call(['auth', 'token']);
  assert.strictEqual(auth.status, 0, auth.stderr);
  assert.strictEqual(auth.stdout.trim(), expected);
  const credential = call(['auth', 'git-credential', 'get'], 'protocol=https\nhost=github.com\n\n');
  assert.strictEqual(credential.status, 0, credential.stderr);
  assert.ok(credential.stdout.split('\n').includes(`password=${expected}`));
}
function ghRun(comments = []) {
  return (...args) => args[1] === 'graphql'
    ? JSON.stringify({ data: { repository: { i11: { title: 'Approved', body: 'body', lastEditedAt: null, renames: { nodes: [] } } } } })
    : JSON.stringify([comments]);
}
async function main() {
  const jwt = app.jwt(key, now), [header, payload, signature] = jwt.split('.');
  assert.strictEqual(JSON.parse(Buffer.from(header, 'base64url')).alg, 'RS256');
  const claims = JSON.parse(Buffer.from(payload, 'base64url'));
  assert.strictEqual(String(claims.iss), '6434079');
  assert.ok(claims.exp > now / 1000 && claims.exp - now / 1000 < 600);
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url')));

  const calls = [];
  assert.deepStrictEqual(await app.mint(repo, { key, now, fetch: fakeFetch(1, now, calls) }), { token: token(1), expires: now + 3600000 });
  assert.strictEqual(calls[0].url, `https://api.github.com/repos/${q.OWNER}/${repo}/installation`);
  assert.strictEqual(calls[1].url, 'https://api.github.com/app/installations/123/access_tokens');
  assert.strictEqual(calls[1].options.method, 'POST');
  assert.deepStrictEqual(JSON.parse(calls[1].options.body), { repositories: [repo] });
  await assert.rejects(app.mint(repo, { key, now, fetch: async url => response(url.endsWith('/installation') ? { id: 123 } : { token: 'wrong', expires_at: new Date(now + 3600000).toISOString(), repositories: only }) }), /usable token/);
  assert.strictEqual(calls[1].options.headers['content-type'], 'application/json');
  for (const id of [undefined, 0, '123']) await assert.rejects(app.mint(repo, { key, now, fetch: async url => response(url.endsWith('/installation') ? { id } : assert.fail('asked for a token')) }), /no installation/);
  const other = { full_name: 'Haiethan1/other' };
  for (const repositories of [undefined, [], [other], [...only, other], [{ full_name: `outsider/${repo}` }]]) {
    await assert.rejects(app.mint(repo, { key, now, fetch: async url => response(url.endsWith('/installation') ? { id: 123 } : { token: token(1), expires_at: new Date(now + 3600000).toISOString(), repositories }) }), /not limited/, JSON.stringify(repositories));
  }
  await assert.rejects(app.mint(repo, { key, now, fetch: async () => ({ ok: false, status: 403, json: async () => ({ message: 'response-body-secret' }) }) }), e => {
    assert.match(e.message, /403/); assert.ok(!e.message.includes(jwt)); assert.ok(!e.message.includes('response-body-secret')); return true;
  });

  const dir = path.join(state, 'logins', 'worker');
  app.save(dir, { token: token(1), expires: now + 3600000 });
  function readonlyCheck(value) {
    fs.chmodSync(dir, 0o500);
    for (const name of ['hosts.yml', 'config.yml', 'expires']) fs.chmodSync(path.join(dir, name), 0o400);
    try { checkGh(dir, value); } finally { fs.chmodSync(dir, 0o700); }
  }
  readonlyCheck(token(1));
  assert.strictEqual(await app.renewIfDue(repo, dir, { key, now: now + 20 * 60000, fetch: () => assert.fail('renewed early') }), false);
  assert.strictEqual(await app.renewIfDue(repo, dir, { key, now: now + 31 * 60000, fetch: fakeFetch(2, now + 31 * 60000) }), true);
  readonlyCheck(token(2));
  assert.strictEqual(await app.renewIfDue(repo, dir, { key, now: now + 62 * 60000, fetch: fakeFetch(3, now + 62 * 60000) }), true);
  readonlyCheck(token(3));
  const logs = [];
  assert.strictEqual(await app.renewIfDue(repo, dir, { key, now: now + 93 * 60000, fetch: async () => { throw Error('offline'); }, log: e => logs.push(e) }), false);
  assert.ok(logs.length); readonlyCheck(token(3));
  assert.strictEqual(await app.renewIfDue(repo, dir, { key, now: now + 93 * 60000, fetch: async () => { throw Error('offline'); }, log: () => { throw Error('disk full'); } }), false);

  const stub = path.join(home, 'fetch-stub.js');
  fs.writeFileSync(stub, `globalThis.fetch = async url => ({ok:true,json:async()=>url.endsWith('/installation')?{id:123}:{token:${JSON.stringify(token(4))},expires_at:new Date(Date.now()+3600000).toISOString(),repositories:${JSON.stringify(only)}}});\n`);
  const childDir = path.join(home, 'child-login');
  const child = spawn(process.execPath, ['-r', stub, path.join(__dirname, 'app-token.js'), 'renew', repo, childDir], { env: cleanEnv, stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = ''; child.stderr.on('data', x => { stderr += x; });
  const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  for (let i = 0; i < 100 && !fs.existsSync(path.join(childDir, 'hosts.yml')); i++) await new Promise(r => setTimeout(r, 20));
  assert.ok(fs.existsSync(path.join(childDir, 'hosts.yml')), stderr);
  checkGh(childDir, token(4));
  assert.ok(fs.existsSync(path.join(childDir, 'ready')));
  child.stdin.end();
  const result = await Promise.race([exited, new Promise(resolve => setTimeout(() => resolve(null), 3000))]);
  if (!result) child.kill();
  assert.deepStrictEqual(result, { code: 0, signal: null });

  const deny = w.workerSettings(w.guarded({ home, repos: home, app: true }), home).permissions.deny;
  for (const p of ['.ssh', '.config/gh-worker', '.claude/queue/logins']) assert.ok(deny.includes(`Read(/${path.join(home, p)}/**)`), p);
  if (process.platform === 'darwin' && !process.env.SKIP_SANDBOX_TESTS) {
    const fake = fs.mkdtempSync(path.join(home, 'sandbox-')); // not the test's own queue folder, which must stay untouched
    const old = path.join(fake, '.config/gh-worker/hosts.yml'), own = path.join(fake, '.claude/queue/logins/own'), other = path.join(fake, '.claude/queue/logins/other');
    const pem = path.join(fake, '.ssh/agent-app.pem');
    fs.mkdirSync(path.dirname(pem)); fs.writeFileSync(pem, key);
    for (const file of [old, path.join(own, 'hosts.yml'), path.join(other, 'hosts.yml')]) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'fixture'); }
    const run = (profile, script, file) => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', script, 'sh', file], { stdio: 'ignore' }).status;
    const withLogin = w.profile({ home: fake, repos: fake, login: own });
    for (const file of [pem, old, path.join(other, 'hosts.yml')]) assert.notStrictEqual(run(withLogin, 'cat "$1"', file), 0, file);
    assert.strictEqual(run(withLogin, 'cat "$1"', path.join(own, 'hosts.yml')), 0);
    assert.notStrictEqual(run(withLogin, 'echo x >> "$1"', path.join(own, 'hosts.yml')), 0);
    const noLogin = w.profile({ home: fake, repos: fake });
    for (const file of [path.join(own, 'hosts.yml'), path.join(other, 'hosts.yml')]) assert.notStrictEqual(run(noLogin, 'cat "$1"', file), 0);
    assert.strictEqual(run(noLogin, 'cat "$1"', old), 0);
    // The worker's first command, with gh inside the real sandbox reading a login folder it cannot write.
    if (ghAvailable) {
      app.save(own, { token: token(5), expires: now });
      const preflight = (profile, more) => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/bash', path.join(__dirname, 'preflight.sh')],
        { env: { PATH: process.env.PATH, HOME: fake, GH_CONFIG_DIR: own, GH_PROMPT_DISABLED: '1', ...more }, encoding: 'utf8' });
      const good = preflight(withLogin, { QUEUE_BOT: '1' });
      assert.match(good.stdout, /^PREFLIGHT OK$/m, good.stdout + good.stderr);
      assert.match(preflight(withLogin, { QUEUE_BOT: '1', GH_TOKEN: token(5) }).stdout, /GH_TOKEN is set/);
      assert.match(preflight(withLogin, {}).stdout, /not using the limited token/);
      fs.rmSync(old); // a readable folder is enough: the token need not be in hosts.yml
      assert.match(preflight(noLogin, { QUEUE_BOT: '1' }).stdout, /old login is readable/);
    }
  }

  const bot = { login: 'sw-factory-worker[bot]' }, gqlBot = { login: 'sw-factory-worker', __typename: 'Bot' };
  assert.ok(review.isBot(bot)); assert.ok(review.isBot(gqlBot));
  for (const u of [{ login: 'sw-factory-worker', __typename: 'User' }, { login: 'other[bot]' }, { login: 'other', __typename: 'Bot' }]) assert.strictEqual(review.isBot(u), false);
  const date = '2025-01-01T00:00:00Z';
  const comment = { user: bot, body: 'bot comment', created_at: date, updated_at: date };
  assert.strictEqual(q.ownUnedited(comment), false);
  assert.deepStrictEqual(q.approvedIssue(ghRun([comment]), repo, 11, '2026-01-01T00:00:00Z').comments, []);
  const history = [{ activity_type: 'branch_creation', actor: { login: q.OWNER } }, { activity_type: 'push', actor: bot, after: 'head' }];
  const pushed = h => review.onlyOwnerPushed(() => JSON.stringify([h]), `${q.OWNER}/${repo}`, 'branch', 'head', q.OWNER);
  assert.strictEqual(pushed(history), true);
  assert.strictEqual(pushed([...history, { actor: { login: 'outsider' } }]), false);
  const dotted = token('abc') + '.more.parts';
  assert.ok(!redact(`before ${dotted} after`).includes(dotted));
  assert.ok(!redact(`before ${dotted} after`).includes('more.parts'));
  if (ghAvailable) {
    const script = path.join(__dirname, '../skills/antigravity/scripts/agy-common.sh');
    const agy = spawnSync('bash', ['-c', 'source "$1"; agy_login', 'bash', script], { env: { ...cleanEnv, GH_CONFIG_DIR: dir, QUEUE_WORKER: 'test', QUEUE_BOT: '1' }, encoding: 'utf8' });
    assert.strictEqual(agy.status, 0, agy.stderr);
  }

  const repos = path.join(home, 'repos');
  for (const name of Object.keys(q.REPOS)) { fs.mkdirSync(path.join(repos, name, '.git'), { recursive: true }); fs.mkdirSync(path.join(repos, `${name}-wt`, 'queue-11'), { recursive: true }); }
  fs.writeFileSync(path.join(state, 'settings.json'), JSON.stringify({ app: true, repos_dir: repos }));
  fs.writeFileSync(path.join(state, 'state.json'), JSON.stringify({ workers: { 'party-games#11': { name: 'test-worker', approved: '2026-01-01T00:00:00Z', runs: [] } } }));
  const events = [], dirs = [];
  const deps = { dir: state, sandbox: o => { if (o.login) assert.ok(fs.existsSync(o.login), 'the profile resolves links in a folder that exists'); return '(version 1)'; }, login: () => ghRun(), log: () => {}, startHelper: () => ({ socket: 'unused', close: () => {} }),
    mint: (r, d) => { assert.strictEqual(r, repo); assert.match(d, /logins[\\/]test-worker\.\d+$/); app.save(d, { token: token(9), expires: Date.now() }); dirs.push(d); events.push('mint'); },
    renew: () => { events.push('renew'); return { close: () => events.push('closed') }; },
    spawn: (cmd, args, opts) => { events.push(cmd === 'claude' ? 'claude' : 'preflight'); if (cmd === 'claude') { assert.strictEqual(opts.env.GH_CONFIG_DIR, dirs.at(-1)); assert.strictEqual(opts.env.GH_TOKEN, undefined); assert.strictEqual(opts.env.QUEUE_BOT, '1'); } return { status: 0, stdout: 'PREFLIGHT OK\n' }; } };
  assert.strictEqual(w.worker('party-games#11', deps), 0);
  assert.deepStrictEqual(events, ['mint', 'renew', 'preflight', 'claude', 'closed']);
  assert.ok(!fs.existsSync(dirs[0]), 'the login goes with its run');
  events.length = 0;
  assert.throws(() => w.worker('party-games#11', { ...deps, mint: () => { events.push('mint'); throw Error('mint failed'); } }), /mint failed/);
  assert.deepStrictEqual(events, ['mint']);
  // The worker goes on only once the renewer runs.
  const script = (name, text) => { const file = path.join(home, name); fs.writeFileSync(file, text); return file; };
  const started = path.join(state, 'logins', 'started');
  fs.mkdirSync(started, { recursive: true });
  w.startRenewer(repo, started, { script: script('slow.js', "setTimeout(() => require('fs').writeFileSync(require('path').join(process.argv[4], 'ready'), ''), 200);") }).close();
  assert.ok(fs.existsSync(path.join(started, 'ready')), 'waited for it');
  assert.throws(() => w.startRenewer(repo, path.join(state, 'logins', 'dead'), { script: script('dies.js', 'process.exit(1);'), wait: 500 }), /did not start/);
  // A killed worker only closes the renewer's input.
  const left = path.join(state, 'logins', 'killed');
  app.save(left, { token: token(8), expires: Date.now() + 3600000 });
  const gone = spawnSync(process.execPath, [path.join(__dirname, 'app-token.js'), 'renew', repo, left], { input: '', encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(gone.status, 0, gone.stderr);
  assert.ok(!fs.existsSync(left), 'the renewer removes the login when its input closes');
  console.log(`ok${ghAvailable ? '' : ' (gh unavailable; gh checks skipped)'}${process.platform === 'darwin' && process.env.SKIP_SANDBOX_TESTS ? ' (sandbox checks skipped)' : ''}`);
}
main().catch(e => { console.error(e); process.exitCode = 1; });
