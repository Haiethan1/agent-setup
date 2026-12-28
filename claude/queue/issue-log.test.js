require('./test-home');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
const { readLog, redact, slug } = require('./issue-log');
const ui = require('./ui');

// Made up, and put together here so that no scanner takes them for real ones.
const fake = (...parts) => parts.join('');
const SECRETS = {
  github: fake('gh', 'p_', 'a1B2c3D4e5F6g7H8i9J0a1B2c3D4'),
  anthropic: fake('sk-', 'ant-api03-', 'zzzzyyyyxxxx'),
  aws: fake('AK', 'IA', 'ABCDEFGHIJKLMNOP'),
  jwt: fake('ey', 'JhbGciOi.', 'eyJzdWIiOiIx.', 'sigsigsig'),
  pem: fake('-----BEGIN RSA ', 'PRIVATE KEY-----\n', 'MIIEfakefakefake\nmorefakelines\n', '-----END RSA ', 'PRIVATE KEY-----'),
  env: 'hunter2-plain',
  bearer: 'abcdefgh12345678',
  url: 'pa55word-in-url',
  random: fake('Qm9ndXNLZXkx', 'MjM0NTY3ODkwQUJDREVGZ2hpamts'),
  webhook: 'https://discord.com/api/webhooks/123/abcDEF',
  page: 'the-page-token-itself',
};
const planted = [
  'token ' + SECRETS.github, 'key ' + SECRETS.anthropic + ' and ' + SECRETS.aws, SECRETS.jwt, SECRETS.pem,
  'export DB_PASSWORD=' + SECRETS.env, '"apiKey": "' + SECRETS.env + '"', 'deploy --token ' + SECRETS.env, 'curl -u me:' + SECRETS.env + ' x',
  'Authorization: Bearer ' + SECRETS.bearer, 'git clone https://me:' + SECRETS.url + '@github.com/x/y', SECRETS.random, SECRETS.webhook,
  SECRETS.page, 'split ' + SECRETS.github.slice(0, 8) + '\u{200b}' + SECRETS.github.slice(8),
].join('\n');
const leaked = text => Object.entries(SECRETS).filter(([, value]) => text.includes(value.split('\n')[1] ?? value)).map(([name]) => name);

test('planted secrets are removed and ordinary text is kept', () => {
  const clean = redact(planted, [SECRETS.page]);
  assert.deepEqual(leaked(clean), []);
  assert.ok(!clean.includes('MIIEfake'));
  const ordinary = 'Pushed 4f1c2aa9b0d3e5f6a7b8c9d0e1f2a3b4c5d6e7f8 to claude/queue/issue-log.test.js: 212 passed';
  assert.equal(redact(ordinary), ordinary);
});

test('a quoted secret with an escaped or cut-off quote is removed whole', () => {
  for (const text of ['export DB_PASSWORD="demo\\"phrase"', "password: 'demo\\'phrase'", 'x '.repeat(9985) + 'DB_PASSWORD="demo phrase remainder"', 'curl -d "{\\"password\\":\\"demo-phrase\\"}"']) {
    assert.doesNotMatch(redact(text), /phrase|demo/);
  }
});

test('every part of a header, an escaped value and a value over two lines is removed', () => {
  for (const text of ['curl -d "{\\"password\\": \\"correct horse demo-plain\\"}"', "curl -H 'Cookie: theme=dark; session=demo-plain'",
    'Authorization: ApiKey demo-plain', 'DB_PASSWORD="first\ndemo-plain"', "curl -b 'theme=dark; sid=demo-plain' x", '["--password","demo-plain"]',
    'PASS=demo-plain', '"cookie": "theme=dark;\nsession=demo-plain"', 'curl -u "admin:correct horse demo-plain" https://example.test', 'passphrase: demo-plain', '**Password:** demo-plain', '**Password**: demo-plain']) {
    assert.doesNotMatch(redact(text), /demo|horse/, text);
  }
});

test('one odd entry does not hide the rest', () => {
  const { dir, line, read } = setup();
  const odd = JSON.parse(line([{ type: 'text', text: 'odd' }]));
  odd.timestamp = { toString: null };
  fs.writeFileSync(path.join(dir, name(1)), JSON.stringify(odd) + '\n' + line([{ type: 'text', text: 'fine' }]));
  assert.deepEqual(read().lines.map(l => l.text), ['fine']);
});

test('hostile input cannot hang it', () => {
  const from = Date.now();
  for (const text of ['a.'.repeat(1e6), 'token'.repeat(1e5), 'eyJaaaaa-'.repeat(1e5), 'x '.repeat(1e6), 'a'.repeat(19000) + ' ' + 'b'.repeat(1e6), 'password="' + '\\'.repeat(1e5)]) redact(text);
  assert.ok(Date.now() - from < 5000);
});

function setup() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'issue-log-')));
  const repos = path.join(home, 'repos'), folder = path.join(repos, 'party-games-wt', 'queue-7');
  fs.mkdirSync(repos);
  const dir = path.join(home, '.claude', 'projects', slug(folder));
  fs.mkdirSync(dir, { recursive: true });
  const line = (content, more) => JSON.stringify({ type: 'assistant', cwd: folder, timestamp: '2026-01-01T10:00:00Z', message: { content }, ...more }) + '\n';
  const read = () => readLog({ repo: 'party-games', number: 7, repos, home, known: [SECRETS.page] });
  return { home, repos, folder, dir, line, read };
}
const name = n => '00000000-0000-0000-0000-00000000000' + n + '.jsonl';

test('shows what was said and run, without secrets, results or written files, after the worktree is gone', () => {
  const { dir, line, read, folder } = setup();
  fs.writeFileSync(path.join(dir, name(1)), [
    line([{ type: 'text', text: planted }, { type: 'thinking', thinking: 'HIDDEN-thinking' }]),
    line([{ type: 'tool_use', name: 'Bash', input: { description: 'use ' + SECRETS.github, command: 'cat > .env <<EOF\nHIDDEN-heredoc\nEOF' } }]),
    line([{ type: 'tool_use', name: 'Write', input: { file_path: 'a.js', content: 'HIDDEN-content' } }]),
    line([{ type: 'text', text: 'x '.repeat(495) + SECRETS.github }]),
    JSON.stringify({ type: 'user', cwd: folder, message: { content: [{ type: 'tool_result', content: 'HIDDEN-result "assistant"' }] } }) + '\n',
    line([{ type: 'text', text: 'HIDDEN-elsewhere' }], { cwd: folder + '2' }),
    '{"type":"assistant", unfinished',
  ].join(''));
  assert.ok(!fs.existsSync(folder));
  const result = read(), out = JSON.stringify(result);
  assert.deepEqual(leaked(out), []);
  assert.ok(!out.includes('HIDDEN'));
  assert.ok(!out.includes(SECRETS.github.slice(0, 10)), 'no half of a secret at the cut');
  assert.match(out, /cat > \.env/);
  assert.equal(result.lines.length, 4);
});

test('a huge log is read quickly and only its newest lines are kept', () => {
  const { dir, line, read } = setup();
  const block = { type: 'text', text: 'a'.repeat(19999) + ' ' + 'b'.repeat(100) };
  fs.writeFileSync(path.join(dir, name(1)), line([{ type: 'text', text: 'oldest' }]) + line(Array(100).fill(block)).repeat(6) + line([{ type: 'text', text: 'newest' }]));
  const from = Date.now(), result = read();
  assert.ok(Date.now() - from < 5000);
  assert.equal(result.cut, true);
  assert.ok(result.lines.length <= 500);
  assert.equal(result.lines[0].text, 'newest');
});

test('text made to be slow to clean ends the read in a few seconds', () => {
  const { dir, line, read } = setup();
  fs.writeFileSync(path.join(dir, name(1)), line(Array(400).fill({ type: 'text', text: 'token'.repeat(4000) })) + line([{ type: 'text', text: 'newest' }]));
  const from = Date.now(), result = read();
  assert.ok(Date.now() - from < 8000);
  assert.equal(result.cut, true);
  assert.equal(result.lines[0].text, 'newest');
});

test('links, hard links and other file names are not read', () => {
  const { home, dir, line, read } = setup();
  const outside = path.join(home, 'outside.jsonl');
  fs.writeFileSync(outside, line([{ type: 'text', text: 'HIDDEN-outside' }]));
  fs.symlinkSync(outside, path.join(dir, name(1)));
  fs.linkSync(outside, path.join(dir, name(2)));
  fs.writeFileSync(path.join(dir, 'notes.jsonl'), line([{ type: 'text', text: 'HIDDEN-name' }]));
  assert.deepEqual(read().lines, []);
  const elsewhere = path.join(home, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, name(3)), line([{ type: 'text', text: 'HIDDEN-folder' }]));
  fs.rmSync(dir, { recursive: true });
  fs.symlinkSync(elsewhere, dir);
  assert.deepEqual(read().lines, []);
});

test('the log needs the token and the loopback address, and takes only a queue issue', async () => {
  const { home, repos, dir, line } = setup();
  fs.writeFileSync(path.join(dir, name(1)), line([{ type: 'text', text: 'hello' }]));
  const state = path.join(home, '.claude', 'queue');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'settings.json'), JSON.stringify({ repos_dir: repos }));
  for (const repo of ['party-games', 'ValorantApp']) fs.mkdirSync(path.join(repos, repo, '.git'), { recursive: true });
  const create = http.createServer;
  let handle;
  try { http.createServer = fn => fn; handle = ui.server({ secret: 'test', dir: state, home }); }
  finally { http.createServer = create; }
  const call = async ({ from = '127.0.0.1', host = '127.0.0.1:47620', auth = 'Bearer test', query = 'repo=party-games&number=7', headers } = {}) => {
    let code, body;
    await handle({ method: 'GET', url: '/api/log?' + query, headers: { authorization: auth, host, ...headers }, socket: { remoteAddress: from, localAddress: from } },
      { writeHead(c) { code = c; }, end(data) { body = data; } });
    return { code, body };
  };
  const ok = await call();
  assert.equal(ok.code, 200, ok.body);
  assert.match(ok.body, /hello/);
  assert.equal((await call({ auth: 'Bearer no' })).code, 401);
  for (const refused of [{ from: '192.168.1.5' }, { host: '192.168.1.5:47620' }, { host: 'mac.example' }, { headers: { 'x-forwarded-for': '10.0.0.2' } }]) {
    const answer = await call(refused);
    assert.equal(answer.code, 403, JSON.stringify(refused));
    assert.ok(!answer.body.includes('hello'));
  }
  for (const query of ['repo=agent-setup&number=7', 'repo=party-games&number=../7', 'repo=__proto__&number=7', 'repo=party-games']) {
    assert.equal((await call({ query })).code, 400, query);
  }
});
