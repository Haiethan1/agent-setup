// node claude/skills/antigravity/scripts/agy.test.js - stub agy, gh and herdr-app; nothing real is called.
require('../../../queue/test-home');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-'));
const bin = path.join(tmp, 'bin'), home = path.join(tmp, 'home'), bare = path.join(tmp, 'bare');
for (const d of [bin, path.join(home, '.config', 'gh-worker'), bare]) fs.mkdirSync(d, { recursive: true });
const seen = path.join(tmp, 'seen'), tabJson = path.join(tmp, 'tab.json');
const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
const normalAgy = `[[ "$1" == usage ]] && { printf '%s' "\${STUB_USAGE:-}"; exit 0; }\n/usr/bin/env > "${seen}"; if [[ \${STUB_OUTPUT+x} ]]; then printf %s "$STUB_OUTPUT"; else printf '%s' '{"response":"ran"}'; fi; printf %s "\${STUB_STDERR:-}" >&2; exit "\${STUB_STATUS:-0}"`;
stub('agy', normalAgy);
stub('gh', '[[ "$GH_CONFIG_DIR" == "$HOME/.config/gh-worker" && -z "$GH_TOKEN$GITHUB_TOKEN" ]] && echo "$STUB_TOKEN" || echo gho_owner');
stub('herdr-app', `printf %s "$3" > "${tabJson}"`);
stub('sleep', ':');

const owner = { PATH: `${bin}:${process.env.PATH}`, HOME: home, HC_TERMINAL_ID: 't1', STUB_TOKEN: 'github_pat_limited',
  GH_TOKEN: 'gho_owner', GITHUB_TOKEN: 'gho_owner', SSH_AUTH_SOCK: '/owner.sock' };
const sh = (script, args, extra) => {
  fs.rmSync(seen, { force: true });
  fs.rmSync(tabJson, { force: true });
  return spawnSync('bash', [path.join(__dirname, script), ...args], { env: { ...owner, ...extra }, encoding: 'utf8' });
};
const got = () => Object.fromEntries(fs.readFileSync(seen, 'utf8').split('\n').filter(Boolean).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const limited = env => {
  assert.strictEqual(env.GH_TOKEN, 'github_pat_limited');
  assert.strictEqual(env.GH_CONFIG_DIR, path.join(env.HOME, '.config', 'gh-worker'));
  assert.strictEqual(env.GITHUB_TOKEN, undefined);
  assert.strictEqual(env.SSH_AUTH_SOCK, undefined);
  assert.strictEqual(env.GIT_SSH_COMMAND, 'false');
  assert.strictEqual(env.GIT_CONFIG_COUNT, '4');
  assert.strictEqual(env.GIT_CONFIG_VALUE_2, ''); // drops the keychain helper
  assert.strictEqual(env.GIT_CONFIG_VALUE_3, '!gh auth git-credential');
};

for (const mode of ['read', 'write']) {
  const r = sh('agy-run.sh', [mode, 'hi']);
  assert.strictEqual(r.status, 0, r.stderr);
  limited(got());
}
const attendedFile = path.join(home, '.claude', 'queue', 'calls', 'attended.jsonl');
const lines = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
assert.deepStrictEqual(lines(attendedFile).map(x => [x.agent, x.mode, x.exit, x.ok]), [['gemini', 'read', 0, true], ['gemini', 'write', 0, true]]);

// The tab: the token stays out of what herdr is given, and the tab's own command logs in.
let r = sh('agy-tab.sh', ['n', tmp, 'hi']);
assert.strictEqual(r.status, 0, r.stderr);
const json = fs.readFileSync(tabJson, 'utf8');
assert.ok(!json.includes('github_pat_'));
const [cmd, ...args] = JSON.parse(json).argv;
r = spawnSync(cmd, args, { env: owner, encoding: 'utf8' });
assert.strictEqual(r.status, 0, r.stderr);
limited(got());
fs.rmSync(seen);
assert.strictEqual(spawnSync(cmd, args, { env: { ...owner, STUB_TOKEN: '' }, encoding: 'utf8' }).status, 6);
assert.ok(!fs.existsSync(seen));

// No usable limited login: nothing starts.
for (const extra of [{ STUB_TOKEN: '' }, { STUB_TOKEN: 'gho_other' }, { HOME: bare }]) {
  for (const [script, a] of [['agy-run.sh', ['write', 'hi']], ['agy-tab.sh', ['n', tmp, 'hi']]]) {
    r = sh(script, a, extra);
    assert.strictEqual(r.status, 6, `${script} ${JSON.stringify(extra)}: ${r.stderr}`);
    assert.ok(!fs.existsSync(seen) && !fs.existsSync(tabJson));
  }
}

// A queue worker keeps the login it was given and does not need the folder.
const bareAttended = path.join(bare, '.claude', 'queue', 'calls', 'attended.jsonl');
const bareBefore = fs.readFileSync(bareAttended, 'utf8');
r = sh('agy-run.sh', ['write', 'hi'], { HOME: bare, QUEUE_WORKER: '1', GH_TOKEN: 'github_pat_worker' });
assert.strictEqual(r.status, 0, r.stderr);
assert.strictEqual(got().GH_TOKEN, 'github_pat_worker');
const workerFile = path.join(bare, '.claude', 'agent-calls', 'worker.jsonl');
assert.strictEqual(lines(workerFile).at(-1).issue, '1');
assert.strictEqual(fs.readFileSync(bareAttended, 'utf8'), bareBefore);
const before = lines(attendedFile).length;
r = sh('agy-run.sh', ['read', 'private marker', '--model=gemini-helium-low'], { CLAUDE_CODE_SESSION_ID: 'session-1' });
assert.strictEqual(r.status, 0, r.stderr);
assert.strictEqual(lines(attendedFile).length, before + 1);
assert.strictEqual(lines(attendedFile).at(-1).model, 'gemini-helium-low');
assert.strictEqual(lines(attendedFile).at(-1).session, 'session-1');
assert.ok(!fs.readFileSync(attendedFile, 'utf8').includes('private marker'));
r = sh('agy-run.sh', ['read', 'hi'], { STUB_TOKEN: '' });
assert.deepStrictEqual([r.status, lines(attendedFile).at(-1).exit, lines(attendedFile).at(-1).ok], [6, 6, false]);

// One model check for both.
for (const model of ['claude-x', 'Sonnet-5', 'OPUS', 'haiku', 'GPT-5', 'oss-120b', 'Llama-4', 'mistral', 'grok', 'deepseek', 'qwen']) {
  for (const [script, a] of [['agy-run.sh', ['read', 'hi']], ['agy-tab.sh', ['n', tmp, 'hi']]]) {
    r = sh(script, a, { AGY_MODEL: model });
    assert.strictEqual(r.status, 5, `${script} ${model}`);
    assert.ok(!fs.existsSync(seen) && !fs.existsSync(tabJson));
  }
}
for (const extra of [['--model', 'claude-x'], ['--model=gpt-5'], ['-model', 'opus']]) assert.strictEqual(sh('agy-run.sh', ['read', 'hi', ...extra]).status, 5, extra.join(' '));
assert.strictEqual(sh('agy-run.sh', ['read', 'hi', '--add-dir', '/x/opus', '--model', 'gemini-helium-low']).status, 0);

// Helium is the default policy; the override never permits known third-party models.
for (const [script, args] of [['agy-run.sh', ['read', 'hi']], ['agy-tab.sh', ['n', tmp, 'hi']]]) {
  for (const [model, override, status] of [
    ['gemini-helium-high', '', 0], ['gemini-4-hydrogen', '', 5],
    ['gemini-4-hydrogen', '1', 0], ['claude-x', '1', 5],
  ]) {
    r = sh(script, args, { AGY_MODEL: model, AGY_ALLOW_OTHER_GEMINI: override });
    assert.strictEqual(r.status, status, `${script} ${model}: ${r.stderr}`);
    if (status === 5) assert.match(r.stderr, /^AGY_MODEL_REFUSED/m);
    if (status === 5 && model === 'gemini-4-hydrogen') assert.match(r.stderr, /AGY_ALLOW_OTHER_GEMINI=1/);
  }
}
for (const flag of ['--model', '-model', '--model=', '-model=']) {
  const args = flag.endsWith('=') ? [flag + 'gemini-4-hydrogen'] : [flag, 'gemini-4-hydrogen'];
  assert.strictEqual(sh('agy-run.sh', ['read', 'hi', ...args]).status, 5);
  assert.strictEqual(sh('agy-run.sh', ['read', 'hi', ...args], { AGY_ALLOW_OTHER_GEMINI: '1' }).status, 0);
  const third = flag.endsWith('=') ? [flag + 'claude-x'] : [flag, 'claude-x'];
  assert.strictEqual(sh('agy-run.sh', ['read', 'hi', ...third], { AGY_ALLOW_OTHER_GEMINI: '1' }).status, 5);
}
for (const [output, format, status, denied] of [
  ['', 'json', 1], ['not json', 'json', 1], ['{"response":""}', 'json', 1],
  [JSON.stringify({ response: '  \t ' }), 'json', 1],
  ['{"response":"","denied_actions":["blocked"]}', 'json', 1, 'blocked'],
  ['{"response":"answer"}', 'json', 0], ['', 'text', 1], ['  \t ', 'text', 1], ['answer', 'text', 0],
]) {
  r = sh('agy-run.sh', ['read', 'hi'], { STUB_OUTPUT: output, AGY_FORMAT: format });
  assert.strictEqual(r.status, status, `${format} ${JSON.stringify(output)}: ${r.stderr}`);
  assert.strictEqual(r.stdout, output + '\n');
  if (status) assert.match(r.stderr, /AGY_EMPTY_RESPONSE/);
  if (denied) assert.ok(r.stderr.includes(denied));
}

// agy's stderr must not affect the answer, but must still reach the caller.
r = sh('agy-run.sh', ['read', 'hi'], { STUB_OUTPUT: '{"response":"answer"}', STUB_STDERR: 'warning\n' });
assert.strictEqual(r.status, 0, r.stderr);
assert.strictEqual(r.stdout, '{"response":"answer"}\n');
assert.match(r.stderr, /warning/);
r = sh('agy-run.sh', ['read', 'hi'], { AGY_FORMAT: 'text', STUB_OUTPUT: '', STUB_STDERR: 'warning\n' });
assert.strictEqual(r.status, 1);
assert.match(r.stderr, /AGY_EMPTY_RESPONSE/);
assert.match(r.stderr, /warning/);
r = sh('agy-run.sh', ['read', 'hi'], { STUB_OUTPUT: '', STUB_STDERR: 'quota exhausted\n', STUB_STATUS: '1' });
assert.strictEqual(r.status, 4);
assert.match(r.stderr, /quota exhausted/);
assert.deepStrictEqual([lines(attendedFile).at(-1).exit, lines(attendedFile).at(-1).ok], [4, false]);
r = sh('agy-run.sh', ['read', 'hi'], { STUB_OUTPUT: '', STUB_STDERR: 'not recognized as a known model\n', STUB_STATUS: '1' });
assert.strictEqual(r.status, 3);
assert.match(r.stderr, /not recognized as a known model/);
r = sh('agy-run.sh', ['read', 'hi'], { AGY_FORMAT: 'stream-json' });
assert.strictEqual(r.status, 2);
assert.match(r.stderr, /json or text/);
for (const args of [['--output-format', 'text'], ['--output-format=text'], ['-output-format', 'text'], ['-output-format=text']]) {
  r = sh('agy-run.sh', ['read', 'hi', ...args]);
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /AGY_FORMAT/);
  assert.ok(!fs.existsSync(seen));
}
r = sh('agy-run.sh', ['quota']);
assert.strictEqual(r.status, 1);
assert.match(r.stderr, /could not read quota \(agy usage\)/);
r = sh('agy-run.sh', ['read', 'hi'], { TMPDIR: tmp });
assert.strictEqual(r.status, 0, r.stderr);
assert.ok(!fs.readdirSync(tmp).some(name => name.startsWith('agy-stderr.')));

// Decimal Gemini quota percentages are compared numerically without bash arithmetic errors.
r = sh('agy-run.sh', ['read', 'hi'], { STUB_USAGE: 'Gemini Models\t5h\t2.5%\t2026-12-29T00:00:00Z\n' });
assert.strictEqual(r.status, 4, r.stderr);
assert.match(r.stderr, /AGY_QUOTA_LOW: Gemini quota at 2\.5%/);
assert.doesNotMatch(r.stderr, /syntax error|arithmetic operator/);
r = sh('agy-run.sh', ['read', 'hi'], { STUB_USAGE: 'Gemini Models\t5h\t12.5%\t2026-12-29T00:00:00Z\n' });
assert.strictEqual(r.status, 0, r.stderr);
assert.match(r.stderr, /AGY_QUOTA_WARN: Gemini quota at 12\.5%/);
assert.doesNotMatch(r.stderr, /syntax error|arithmetic operator/);
r = sh('agy-run.sh', ['read', 'hi'], { STUB_USAGE: 'Gemini Models\t5h\t50.5%\t2026-12-29T00:00:00Z\n' });
assert.strictEqual(r.status, 0, r.stderr);
assert.doesNotMatch(r.stderr, /AGY_QUOTA_|syntax error|arithmetic operator/);

// agy-tab.sh sources agy-otel.env safely when HOME contains spaces.
const spacedHome = path.join(tmp, 'home with spaces');
fs.mkdirSync(path.join(spacedHome, '.config', 'gh-worker'), { recursive: true });
fs.writeFileSync(path.join(spacedHome, '.config', 'agy-otel.env'), 'export AGY_OTEL_TEST=loaded\n');
r = sh('agy-tab.sh', ['n', tmp, 'hi'], { HOME: spacedHome });
assert.strictEqual(r.status, 0, r.stderr);
const [spacedCmd, ...spacedArgs] = JSON.parse(fs.readFileSync(tabJson, 'utf8')).argv;
r = spawnSync(spacedCmd, spacedArgs, { env: { ...owner, HOME: spacedHome }, encoding: 'utf8' });
assert.strictEqual(r.status, 0, r.stderr);
assert.strictEqual(r.stderr, '');
assert.strictEqual(got().AGY_OTEL_TEST, 'loaded');

// hc does not pass the environment on, so agy-hc.sh must name what the wrapper needs.
stub('hc', 'printf "%s\\n" "$@"');
r = sh('agy-hc.sh', ['read', 'hi'], { AGY_ALLOW_OTHER_GEMINI: '1', AGY_FORMAT: 'text', CLAUDE_CODE_SESSION_ID: 'session-1' });
assert.strictEqual(r.status, 0, r.stderr);
assert.match(r.stdout, /^AGY_ALLOW_OTHER_GEMINI=1$/m);
assert.match(r.stdout, /^AGY_FORMAT=text$/m);
assert.match(r.stdout, /^CLAUDE_CODE_SESSION_ID=session-1$/m);

// A signal while agy is running leaves no known exit status to record.
(async () => {
  const pidFile = path.join(tmp, 'agy.pid');
  stub('agy', `[[ "$1" == usage ]] && exit 0\necho $$ > "${pidFile}"\nexec /bin/sleep 30`);
  const child = spawn('bash', [path.join(__dirname, 'agy-run.sh'), 'read', 'hi'], { env: owner, stdio: 'ignore' });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  let stubPid;
  try {
    for (let i = 0; i < 200 && !fs.existsSync(pidFile); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(fs.existsSync(pidFile), 'blocking agy did not start');
    stubPid = Number(fs.readFileSync(pidFile, 'utf8'));
    child.kill('SIGTERM');
    process.kill(stubPid, 'SIGTERM');
    stubPid = undefined;
    const result = await closed;
    assert.strictEqual(result.signal, 'SIGTERM');
    assert.deepStrictEqual([lines(attendedFile).at(-1).exit, lines(attendedFile).at(-1).ok], [null, false]);
  } finally {
    if (stubPid) { try { process.kill(stubPid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; } }
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    stub('agy', normalAgy);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('ok');
})().catch(err => { console.error(err); process.exitCode = 1; });
