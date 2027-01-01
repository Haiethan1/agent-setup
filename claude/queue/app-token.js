#!/usr/bin/env node
// The bot's GitHub login for queue workers (#114): a one-hour installation token of the GitHub App, made from its
// private key and written where the worker's gh and git read it on every call. Only unsandboxed processes run this:
// workers may read the login, never the key.
//   node app-token.js once <repo> <dir>    write a fresh login
//   node app-token.js renew <repo> <dir>   keep it fresh until stdin closes (the worker process has ended)
const crypto = require('crypto'), fs = require('fs'), os = require('os'), path = require('path');

const APP_ID = 6434079;
const OWNER = 'Haiethan1';
const KEY = () => path.join(os.homedir(), '.ssh', 'agent-app.pem');
const RENEW_AT = 30 * 60e3, EVERY = 60e3; // renew with half an hour left

const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function jwt(key, now = Date.now()) {
  const at = Math.floor(now / 1000);
  const body = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: at - 60, exp: at + 540, iss: String(APP_ID) })}`;
  return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
}

// { token, expires } for one repo only.
async function mint(repo, { key = fs.readFileSync(KEY(), 'utf8'), fetch = globalThis.fetch, now = Date.now() } = {}) {
  const auth = jwt(key, now);
  const call = async (url, options = {}) => {
    const r = await fetch(`https://api.github.com/${url}`, { ...options, signal: AbortSignal.timeout(30000),
      headers: { authorization: `Bearer ${auth}`, accept: 'application/vnd.github+json', 'user-agent': 'agent-queue',
        ...(options.body && { 'content-type': 'application/json' }) } });
    // Only the status: a body could repeat what was sent.
    if (!r.ok) throw new Error(`GitHub refused ${url}: HTTP ${r.status}`);
    return r.json();
  };
  const { id } = await call(`repos/${OWNER}/${repo}/installation`);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`GitHub sent no installation for ${repo}`);
  const made = await call(`app/installations/${id}/access_tokens`, { method: 'POST', body: JSON.stringify({ repositories: [repo] }) });
  if (!/^ghs_[\w.-]+$/.test(made.token) || !Number.isFinite(Date.parse(made.expires_at))) throw new Error('GitHub sent no usable token');
  // A token for more than this repo must never reach a worker.
  const scope = Array.isArray(made.repositories) ? made.repositories.map(r => String(r?.full_name).toLowerCase()) : [];
  if (scope.length !== 1 || scope[0] !== `${OWNER}/${repo}`.toLowerCase()) throw new Error(`GitHub's token is not limited to ${repo}`);
  return { token: made.token, expires: Date.parse(made.expires_at) };
}

// A GH_CONFIG_DIR. Each file is swapped in whole, so a reader never sees half of one. config.yml says "version 1",
// so gh does not try to migrate the folder, which the worker cannot write.
function save(dir, { token, expires }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const put = (name, text) => {
    const file = path.join(dir, name);
    fs.writeFileSync(`${file}.new`, text, { mode: 0o600 });
    fs.renameSync(`${file}.new`, file);
  };
  put('config.yml', 'version: "1"\n');
  put('hosts.yml', `github.com:\n    oauth_token: ${token}\n    user: x-access-token\n    git_protocol: https\n`);
  put('expires', String(expires));
}

// Every login under a queue folder, so logs can have them removed.
function tokens(stateDir) {
  const logins = path.join(stateDir, 'logins');
  let names = [];
  try { names = fs.readdirSync(logins); } catch { return []; }
  return names.flatMap(name => {
    try { return fs.readFileSync(path.join(logins, name, 'hosts.yml'), 'utf8').match(/ghs_[\w.-]+/g) || []; } catch { return []; }
  });
}

const fresh = async (repo, dir, deps) => save(dir, await mint(repo, deps));

// One look: renew if the login is near its end or cannot be read. Wall-clock time, since the Mac sleeps.
// A failure keeps the old login, and the next look tries again.
async function renewIfDue(repo, dir, deps = {}) {
  const { now = Date.now(), log } = deps;
  let expires = 0;
  try { expires = Number(fs.readFileSync(path.join(dir, 'expires'), 'utf8')); } catch { /* no login yet */ }
  if (expires - now > RENEW_AT) return false;
  try { await fresh(repo, dir, deps); return true; }
  catch (e) {
    try { log?.({ command: 'app-token', result: 'error', reason: `${repo}: could not renew a worker's login: ${e.message}` }); }
    catch { /* a full disk must not end the renewer */ }
    return false;
  }
}

async function main([mode, repo, dir]) {
  if (!['once', 'renew'].includes(mode) || !repo || !dir) throw new Error('usage: app-token.js once|renew <repo> <dir>');
  if (mode === 'once') return fresh(repo, dir);
  const { writeLog } = require('./queue');
  // The login goes with its worker, also one that was killed. Removed here, so no renewal can put it back.
  const done = () => { fs.rmSync(dir, { recursive: true, force: true }); process.exit(); };
  process.stdin.on('end', done).on('error', done).resume();
  // The worker starts nothing until this file says that renewal is running.
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'ready'), '');
  for (;;) {
    await renewIfDue(repo, dir, { log: writeLog });
    await new Promise(r => setTimeout(r, EVERY));
  }
}

module.exports = { APP_ID, RENEW_AT, KEY, jwt, mint, save, tokens, renewIfDue };
if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });
