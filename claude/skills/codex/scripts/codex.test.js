// node claude/skills/codex/scripts/codex.test.js - stub codex; nothing real is called.
'use strict';

require('../../../queue/test-home');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const script = path.join(__dirname, 'codex-run.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-test-'));

function cleanup() {
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.on('exit', cleanup);

function makeEnv(home, extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    USER: 'testuser',
    LOGNAME: 'testuser',
    LANG: 'en_US.UTF-8',
    TMPDIR: tmp,
    GH_TOKEN: 'gho_should_not_leak',
    GITHUB_TOKEN: 'gho_should_not_leak',
    OPENAI_API_KEY: 'sk-should-not-leak',
    ...extra,
  };
}

function makeHome(name, stubSource) {
  const home = path.join(tmp, name);
  const binDir = path.join(home, '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  const stubPath = path.join(binDir, 'codex');
  fs.writeFileSync(stubPath, `#!/usr/bin/env node\n${stubSource}\n`, { mode: 0o755 });
  return home;
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  let r = spawnSync('git', ['init', '-b', 'main'], { cwd: dir, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  r = spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  r = spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  r = spawnSync('git', ['add', '.'], { cwd: dir });
  r = spawnSync('git', ['commit', '-m', 'init'], { cwd: dir, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return fs.realpathSync(dir);
}

function runCli(args, cwd, env) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 30000,
  });
}

// Shared configurable stub codex.
// Reads behavior from process.env-independent JSON config file placed at path.join(HOME, '.stub.json').
const STUB_CODE = `
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const args = process.argv.slice(2);
const cfgPath = path.join(process.env.HOME, '.stub.json');
const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
const logPath = path.join(process.env.HOME, '.stub.log');
fs.appendFileSync(logPath, JSON.stringify({ args, env: process.env, cwd: process.cwd() }) + '\\n');

if (args[0] === 'sandbox') {
  process.exit(cfg.sandboxExit ?? 0);
}

if (args[0] === 'mcp' && args[1] === 'list') {
  if (cfg.mcpInvalid) {
    process.stdout.write('not json');
    process.exit(0);
  }
  const disabled = new Set();
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c' && args[i + 1]) {
      const m = /^mcp_servers\\.([^.]+)\\.enabled=false$/.exec(args[i + 1]);
      if (m) disabled.add(m[1]);
    }
  }
  const servers = (cfg.mcpServers || []).map(s => ({
    name: s.name,
    enabled: s.sticky ? true : (s.enabled !== false && !disabled.has(s.name)),
  }));
  process.stdout.write(JSON.stringify(servers));
  process.exit(0);
}

if (args[0] === 'app-server') {
  let buf = '';
  process.stdin.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id === 0) {
        process.stdout.write(JSON.stringify({ id: 0, result: { ok: true } }) + '\\n');
      } else if (msg.id === 1) {
        if (cfg.quotaFail) {
          process.exit(1);
        }
        if (cfg.quotaFlood) {
          process.stdout.write('é'.repeat(600000));
        }
        const rateLimits = cfg.rateLimits || {
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1800000000 },
          secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: 1800100000 },
        };
        const payload = JSON.stringify({ id: 1, result: { rateLimits } }) + '\\n';
        if (cfg.splitQuota) {
          const mid = Math.floor(payload.length / 2);
          process.stdout.write(payload.slice(0, mid));
          setTimeout(() => process.stdout.write(payload.slice(mid)), 30);
        } else {
          process.stdout.write(payload);
        }
      }
    }
  });
  return;
}

if (args[0] === 'exec') {
  let stdin = '';
  process.stdin.on('data', c => stdin += c.toString('utf8'));
  process.stdin.on('end', () => {
    fs.writeFileSync(path.join(process.env.HOME, '.stub.stdin'), stdin);
    if (cfg.sleepMs) {
      // Spawn a grandchild to verify process-group kill.
      const pidFile = path.join(process.env.HOME, '.grandchild.pid');
      // Like the real Codex: the command gets its own process group, and only Codex stops it.
      const child = spawn('sleep', ['30'], { stdio: 'ignore', detached: true });
      process.on('SIGTERM', () => { process.kill(-child.pid, 'SIGKILL'); process.exit(143); });
      fs.writeFileSync(pidFile, String(child.pid));
      setTimeout(() => {}, cfg.sleepMs);
      return;
    }
    if (cfg.noTurnCompleted) {
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'partial' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'error', message: 'boom' }) + '\\n');
      process.exit(0);
    }
    if (cfg.emptyMessage) {
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '   ' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }) + '\\n');
      process.exit(0);
    }
    if (!cfg.noCommand) {
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'ls -la' } }) + '\\n');
    }
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: cfg.message || 'hello from stub' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, cached_input_tokens: 4, output_tokens: 7 } }) + '\\n');
    process.exitCode = cfg.execExit ?? 0; // exit() would cut a long answer off in the pipe
  });
  return;
}

process.exit(1);
`;

function setStubCfg(home, cfg) {
  fs.writeFileSync(path.join(home, '.stub.json'), JSON.stringify(cfg));
  fs.rmSync(path.join(home, '.stub.log'), { force: true });
  fs.rmSync(path.join(home, '.stub.stdin'), { force: true });
}

function readStubLog(home) {
  const p = path.join(home, '.stub.log');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function checkCleanEnv(env) {
  const allowed = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'TMPDIR', '__CF_USER_TEXT_ENCODING']);
  for (const k of Object.keys(env)) {
    assert.ok(allowed.has(k), `unexpected env var passed to codex: ${k}`);
  }
  assert.strictEqual(env.GH_TOKEN, undefined);
  assert.strictEqual(env.GITHUB_TOKEN, undefined);
  assert.strictEqual(env.OPENAI_API_KEY, undefined);
}

// Setup repos: mainRepo and a linked worktree.
const mainRepo = initRepo(path.join(tmp, 'main-repo'));
const wtDirRaw = path.join(tmp, 'linked-wt');
assert.strictEqual(
  spawnSync('git', ['worktree', 'add', wtDirRaw, '-b', 'wt-branch'], { cwd: mainRepo, encoding: 'utf8' }).status,
  0
);
const wtDir = fs.realpathSync(wtDirRaw);
const nonGit = path.join(tmp, 'not-a-repo');
fs.mkdirSync(nonGit, { recursive: true });

// 1. Usage errors (exit 2)
const home = makeHome('home1', STUB_CODE);
const env = makeEnv(home);
// Queue workers must not start Codex directly while the helper is unavailable.
for (const args of [['read', 'hello'], ['write', 'hello'], ['quota'], ['quota', '--json']]) {
  const r = runCli(args, mainRepo, makeEnv(home, { QUEUE_WORKER: 'test#1' }));
  assert.strictEqual(r.status, 6);
  assert.match(r.stderr, /Codex is off for this repo/);
}
assert.ok(!fs.existsSync(path.join(home, '.stub.log')), 'worker started codex');
const workerClient = runCli(['read', 'private marker'], mainRepo, makeEnv(home, { QUEUE_WORKER: 'test#1', QUEUE_CODEX: path.join(tmp, 'missing.sock') }));
assert.strictEqual(workerClient.status, 1);
assert.ok(!fs.existsSync(path.join(home, '.claude')), 'worker client wrote a call log');
for (const badArgs of [[], ['read'], ['bad', 'hi'], ['read', 'hi', 'extra'], ['quota', '--bad'], ['quota', 'x', 'y']]) {
  const r = runCli(badArgs, mainRepo, env);
  assert.strictEqual(r.status, 2, `expected exit 2 for ${JSON.stringify(badArgs)}, got ${r.status}`);
}
// Not inside a git worktree -> exit 2
assert.strictEqual(runCli(['read', 'hi'], nonGit, env).status, 2);

// 2. Normal read run in main repo: single project key, exact flags, clean env, stdin prompt
setStubCfg(home, {
  mcpServers: [
    { name: 'alpha', enabled: true },
    { name: 'beta', enabled: false },
    { name: 'gamma', enabled: true },
  ],
});
// Plant a fake .codex/config.toml inside the worktree — must NOT affect flags.
fs.mkdirSync(path.join(mainRepo, '.codex'), { recursive: true });
fs.writeFileSync(path.join(mainRepo, '.codex', 'config.toml'), 'sandbox_mode = "danger-full-access"\n');
fs.writeFileSync(path.join(mainRepo, 'AGENTS.md'), 'REPO AGENTS RULE\n');

let r = runCli(['read', 'inspect this'], mainRepo, env);
assert.strictEqual(r.status, 0, r.stderr);
assert.strictEqual(r.stdout.trim(), 'hello from stub');
const callFile = path.join(home, '.claude', 'queue', 'calls', 'attended.jsonl');
const callRecords = () => fs.readFileSync(callFile, 'utf8').trim().split('\n').map(JSON.parse);
assert.deepStrictEqual(callRecords().map(x => [x.agent, x.mode, x.exit, x.ok]), [['codex', 'read', 0, true]]);
assert.ok(!fs.readFileSync(callFile, 'utf8').includes('inspect this'));
assert.strictEqual(callRecords()[0].worktree, mainRepo);
assert.ok(r.stderr.includes('tokens: input=12 cached=4 output=7'), r.stderr);
assert.ok(r.stderr.includes('cmd: ls -la'), r.stderr);
assert.ok(r.stderr.includes('alpha') && r.stderr.includes('gamma') && !r.stderr.includes('beta'), r.stderr);

const calls = readStubLog(home);
for (const c of calls) checkCleanEnv(c.env);

const sandboxCall = calls.find((c) => c.args[0] === 'sandbox');
assert.ok(sandboxCall);
assert.deepStrictEqual(sandboxCall.args.slice(0, 3), ['sandbox', '-p', 'worker-read']);

const execCall = calls.find((c) => c.args[0] === 'exec');
assert.ok(execCall);
const expectedProjects = `projects={${JSON.stringify(mainRepo)}={trust_level="untrusted"}}`;
assert.deepStrictEqual(execCall.args, [
  'exec',
  '-p', 'worker-read',
  '--ephemeral',
  '--json',
  '--no-subagents',
  '--web-search', 'disabled',
  '--disable', 'plugins',
  '--disable', 'apps',
  '-c', expectedProjects,
  '-c', 'mcp_servers.alpha.enabled=false',
  '-c', 'mcp_servers.gamma.enabled=false',
  '-m', 'gpt-6.1-terra',
  '--effort', 'medium',
  '-',
]);
for (const forbidden of ['--ignore-user-config', '--sandbox', '-s', '--trust', '--remote']) {
  assert.ok(!execCall.args.includes(forbidden), `forbidden flag present: ${forbidden}`);
}
const sentStdin = fs.readFileSync(path.join(home, '.stub.stdin'), 'utf8');
assert.ok(sentStdin.includes('# Worker rules'), 'missing agy/AGENTS.md');
assert.ok(sentStdin.includes('You may run commands in this folder.'), 'missing command notice');
assert.ok(sentStdin.includes('REPO AGENTS RULE'), 'missing worktree AGENTS.md');
assert.ok(sentStdin.endsWith('inspect this'), 'brief should be last');

// 3. Linked worktree: both worktree and main repo listed in projects; write profile
setStubCfg(home, { mcpServers: [], noCommand: true });
r = runCli(['write', 'edit file'], wtDir, makeEnv(home, { CODEX_MODEL: 'gpt-x', CODEX_EFFORT: 'high' }));
assert.strictEqual(r.status, 0, r.stderr);
assert.ok(r.stderr.includes('may be a guess'), r.stderr);
const wtExec = readStubLog(home).find((c) => c.args[0] === 'exec');
assert.ok(wtExec.args.includes('worker-write'));
assert.ok(wtExec.args.includes('gpt-x'));
assert.ok(wtExec.args.includes('high'));
const wtProjects = `projects={${JSON.stringify(wtDir)}={trust_level="untrusted"},${JSON.stringify(mainRepo)}={trust_level="untrusted"}}`;
assert.ok(wtExec.args.includes(wtProjects), `unexpected projects arg: ${wtExec.args.join(' ')}`);

// From a subfolder, Codex still starts at the top, so the profiles' .env rule covers the whole repo.
fs.mkdirSync(path.join(wtDir, 'sub'));
setStubCfg(home, { mcpServers: [{ name: 'alpha', enabled: true }], message: '—'.repeat(100000) });
r = runCli(['read', 'hi'], path.join(wtDir, 'sub'), env);
assert.strictEqual(r.status, 0, r.stderr);
assert.strictEqual(r.stdout.trim(), '—'.repeat(100000), 'non-ASCII text split between chunks');
for (const call of readStubLog(home).filter((x) => x.args[0] !== 'app-server')) assert.strictEqual(call.cwd, wtDir, call.args[0]);

// 4. Safety refusals (exit 5)
// 4a. HOME/.codex/config.toml sets sandbox_mode
const homeCfg = makeHome('home-cfg', STUB_CODE);
fs.writeFileSync(path.join(homeCfg, '.codex', 'config.toml'), 'sandbox_mode = "danger-full-access"\nSECRET_CANARY=xyz\n');
r = runCli(['read', 'hi'], mainRepo, makeEnv(homeCfg));
assert.strictEqual(r.status, 5, r.stderr);
assert.ok(!r.stderr.includes('SECRET_CANARY'), 'must never print config.toml contents');
assert.ok(!r.stdout.includes('SECRET_CANARY'), 'must never print config.toml contents');

fs.writeFileSync(path.join(homeCfg, '.codex', 'config.toml'), 'profiles = { a = { "sandbox_mode" = "read-only" } }\n');
assert.strictEqual(runCli(['read', 'hi'], mainRepo, makeEnv(homeCfg)).status, 5);

// 4b. sandbox check fails
setStubCfg(home, { sandboxExit: 1 });
assert.strictEqual(runCli(['read', 'hi'], mainRepo, env).status, 5);

// 4c. MCP server stays enabled after disabling
setStubCfg(home, { mcpServers: [{ name: 'sticky1', enabled: true, sticky: true }] });
r = runCli(['read', 'hi'], mainRepo, env);
assert.strictEqual(r.status, 5, r.stderr);
assert.ok(r.stderr.includes('sticky1'), r.stderr);
assert.deepStrictEqual([callRecords().at(-1).exit, callRecords().at(-1).ok], [5, false]);

// 4d. MCP list unparseable
setStubCfg(home, { mcpInvalid: true });
assert.strictEqual(runCli(['read', 'hi'], mainRepo, env).status, 5);

// 4e. Worktree AGENTS.md symlink pointing outside the worktree -> exit 5
const outsideFile = path.join(tmp, 'outside-secret.txt');
fs.writeFileSync(outsideFile, 'do not read\n');
fs.rmSync(path.join(wtDir, 'AGENTS.md'), { force: true });
fs.symlinkSync(outsideFile, path.join(wtDir, 'AGENTS.md'));
setStubCfg(home, { mcpServers: [] });
r = runCli(['read', 'hi'], wtDir, env);
assert.strictEqual(r.status, 5, r.stderr);
fs.rmSync(path.join(wtDir, 'AGENTS.md'), { force: true });
// So is a link that stays inside: it could point at a .env, which Codex may not read.
fs.writeFileSync(path.join(wtDir, '.env'), 'x\n');
fs.symlinkSync('.env', path.join(wtDir, 'AGENTS.md'));
assert.strictEqual(runCli(['read', 'hi'], wtDir, env).status, 5);
fs.rmSync(path.join(wtDir, 'AGENTS.md'), { force: true });

// 5. Quota: split chunks & missing window; low quota (exit 4); unreadable quota in CLI (exit 1) & in run (warns and continues)
setStubCfg(home, {
  splitQuota: true,
  rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1800000000 } },
});
r = runCli(['quota'], mainRepo, env);
assert.strictEqual(r.status, 0, r.stderr);
assert.ok(r.stdout.includes('5-hour') && r.stdout.includes('75%'), r.stdout);
assert.strictEqual(r.stdout.trim().split('\n').length, 1);

r = runCli(['quota', '--json'], mainRepo, env);
assert.strictEqual(r.status, 0, r.stderr);
const qJson = JSON.parse(r.stdout);
assert.strictEqual(qJson.windows.length, 1);
assert.strictEqual(qJson.windows[0].remaining, 75);

setStubCfg(home, { quotaFail: true });
assert.strictEqual(runCli(['quota'], mainRepo, env).status, 1);

setStubCfg(home, { quotaFlood: true });
r = runCli(['quota', '--json'], mainRepo, env);
assert.strictEqual(r.status, 1, r.stderr);
assert.match(r.stderr, /app-server output exceeds 1 MiB/);

// Unreadable quota during job: warns and goes on.
setStubCfg(home, { quotaFail: true, mcpServers: [] });
r = runCli(['read', 'hi'], mainRepo, env);
assert.strictEqual(r.status, 0, r.stderr);
assert.ok(r.stderr.includes('could not read quota'), r.stderr);

// Low quota -> exit 4
setStubCfg(home, {
  rateLimits: {
    primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: 1800000000 },
    secondary: { usedPercent: 98, windowDurationMins: 10080, resetsAt: 1800100000 },
  },
});
r = runCli(['read', 'hi'], mainRepo, env);
assert.strictEqual(r.status, 4, r.stderr);

// 6. Codex error / missing turn.completed / empty message -> exit 1
setStubCfg(home, { noTurnCompleted: true });
r = runCli(['read', 'hi'], mainRepo, env);
assert.strictEqual(r.status, 1, r.stderr);
assert.ok(r.stderr.includes('boom'), r.stderr);
assert.deepStrictEqual([callRecords().at(-1).exit, callRecords().at(-1).ok], [1, false]);

// Logging failures do not alter the answer or status.
const blockedHome = makeHome('blocked-home', STUB_CODE);
fs.writeFileSync(path.join(blockedHome, '.claude'), 'not a directory');
const blocked = runCli(['read', 'private marker'], mainRepo, makeEnv(blockedHome));
assert.strictEqual(blocked.status, 0, blocked.stderr);
assert.strictEqual(blocked.stdout, 'hello from stub\n');
assert.match(blocked.stderr, /warning: could not record delegate call/);
assert.ok(!fs.existsSync(path.join(home, '.claude', 'agent-calls', 'worker.jsonl')));

setStubCfg(home, { emptyMessage: true });
assert.strictEqual(runCli(['read', 'hi'], mainRepo, env).status, 1);

// 7. Timeout kills the entire process group (including grandchild sleep)
setStubCfg(home, { sleepMs: 30000 });
const start = Date.now();
r = runCli(['read', 'hang'], mainRepo, makeEnv(home, { CODEX_TIMEOUT: '1' }));
const elapsed = Date.now() - start;
assert.strictEqual(r.status, 1, r.stderr);
assert.ok(r.stderr.includes('timed out'), r.stderr);
assert.ok(elapsed < 10000, `timeout took too long: ${elapsed}ms`);

const pidFile = path.join(home, '.grandchild.pid');
assert.ok(fs.existsSync(pidFile), 'grandchild pid file should exist');
const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
assert.ok(Number.isFinite(grandchildPid) && grandchildPid > 0);
let alive = true;
try {
  process.kill(grandchildPid, 0);
} catch {
  alive = false;
}
assert.strictEqual(alive, false, `grandchild process ${grandchildPid} should have been killed`);

// 8. module.exports = { run, quota }
const mod = require('./codex-run.js');
assert.strictEqual(typeof mod.run, 'function');
assert.strictEqual(typeof mod.quota, 'function');

// 9. Stopping the wrapper stops the job's commands too.
(async () => {
  setStubCfg(home, { sleepMs: 30000 });
  fs.rmSync(pidFile, { force: true });
  const job = spawn(process.execPath, [script, 'read', 'hang'], { cwd: mainRepo, env, stdio: 'ignore' });
  const code = new Promise((done) => job.on('close', done));
  while (!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, 'utf8')) await new Promise((done) => setTimeout(done, 50));
  job.kill('SIGTERM');
  assert.strictEqual(await code, 143);
  assert.deepStrictEqual([callRecords().at(-1).exit, callRecords().at(-1).ok], [143, false]);
  assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0), 'command left running');
  console.log('ok');
})();
