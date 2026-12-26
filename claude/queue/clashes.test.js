require('./test-home');
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const q = require('./queue');
const { checkAll } = require('./clashes');
const { waiting } = require('./waiting');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clashes-'));
  const names = Object.keys(q.REPOS).filter(n => q.REPOS[n].check && q.REPOS[n].merge !== false);
  const [repo, other] = names;
  let time = 10000000, develop = 'dev1', included = [{ number: 12, head: 'h12' }, { number: 123, head: 'h123' }];
  let calls = [], code = 1, text = 'conflict: #12 with #123 in file', fail = false;
  const sent = [];
  const state = value => fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(value));
  const settings = value => fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(value));
  state({ on: true });
  settings({ automerge: Object.fromEntries(names.slice(1).map(n => [n, false])) });
  const deps = { dir, now: () => time, login: () => 'login', tell: s => sent.push(s),
    openPrs: (run, full) => { if (fail && full.endsWith('/' + repo)) throw Error('broken'); return { develop, included }; },
    together: async name => { calls.push(name); return { code, text, develop, included: structuredClone(included) }; } };
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'clashes.json')));
  await checkAll(deps); await checkAll(deps);
  assert.deepStrictEqual(calls, [repo]); assert.strictEqual(sent.length, 1);
  included[0].head = 'new'; await checkAll(deps); assert.strictEqual(calls.length, 2); assert.strictEqual(sent.length, 1);
  develop = 'dev2'; text = `${repo}: develop dev2\n${text}`; await checkAll(deps); assert.strictEqual(calls.length, 3);
  assert.strictEqual(sent.length, 1); // the same clash on a newer develop is not news
  const previous = read()[repo]; code = 2; develop = 'dev3'; await checkAll(deps);
  assert.strictEqual(read()[repo].text, previous.text); await checkAll(deps); assert.strictEqual(calls.length, 4);
  time += 3600000; code = 0; text = 'passes'; await checkAll(deps); assert.strictEqual(calls.length, 5); assert.strictEqual(sent.length, 2);
  included = [included[0]]; develop = 'dev4'; code = 1; text = '#12 fails on its own: broken'; await checkAll(deps); assert.strictEqual(calls.length, 6); assert.strictEqual(read()[repo].code, 1);
  state({ on: true, paused: true }); develop = 'dev5'; await checkAll(deps); assert.strictEqual(calls.length, 6);
  state({ on: false }); await checkAll(deps); assert.strictEqual(calls.length, 6);
  state({ on: true }); settings({ automerge: Object.fromEntries(names.map(n => [n, false])) }); await checkAll(deps); assert.strictEqual(calls.length, 6);
  if (other) {
    settings({}); included.push({ number: 123, head: 'h123' }); fail = true;
    const lines = await checkAll(deps); assert(lines.some(s => s.includes('broken'))); assert(calls.includes(other));
  }
  fail = false; settings({ automerge: Object.fromEntries(names.slice(1).map(n => [n, false])) });
  // Each added and removed problem is reported, but an earlier-PR list change is not news.
  included = [{ number: 13, head: 'a' }, { number: 21, head: 'b' }];
  code = 1; develop = 'diff1'; text = '#13 passes alone but fails merged after #12: failed';
  await checkAll(deps); sent.length = 0;
  develop = 'diff2'; text = '#13 passes alone but fails merged after #12, #15: failed\nconflict: #21 with #20 in file';
  await checkAll(deps); assert.strictEqual(sent.length, 1); assert.match(sent[0], /#21/);
  develop = 'diff3'; text = '#13 passes alone but fails merged after #15: failed';
  await checkAll(deps); assert.strictEqual(sent.length, 2); assert.match(sent[1], /gone: conflict: #21/);
  // The message is durable in the same file before delivery is attempted.
  develop = 'durable'; text += '\nconflict: #30 with #31 in file';
  await checkAll({ ...deps, send: async messages => {
    assert(read()[repo].outbox.includes(messages[0])); throw Error('delivery failed');
  } });
  assert(read()[repo].outbox.some(line => line.includes('#30')));
  develop = 'failure'; code = 2; text = 'clone failed'; const logs = [];
  await checkAll({ ...deps, log: entry => logs.push(entry) });
  assert.match(logs[0].reason, /clone failed/); assert.strictEqual(read()[repo].retry.at, time);

  // Another merge holding the repo is not a failure: the next run tries again.
  const kept = JSON.stringify(read()[repo]), runs = calls.length;
  develop = 'busy'; text = 'another queue merge holds this repo';
  await checkAll(deps); await checkAll(deps);
  assert.strictEqual(calls.length, runs + 2); assert.strictEqual(JSON.stringify(read()[repo]), kept);
  // Output of the failed check that looks like a problem line is not one, and long lines are cut.
  code = 1; sent.length = 0; text = `conflict: #30 with #31 in ${'x'.repeat(3000)}\nsuite: #7 fails on its own`;
  await checkAll(deps); assert(sent.every(s => s.length < 400 && !s.includes('#7')));

  code = 1; text = 'not included: #9\nconflict: #123 with #45 in file\nthe check passes with #12 merged';
  included = [{ number: 12, head: 'h12' }, { number: 123, head: 'h123' }, { number: 45, head: 'h45' }, { number: 9, head: 'h9' }];
  develop = 'dev6'; await checkAll(deps);
  const prs = included.map(p => ({ number: p.number, title: 'test', body: '', user: { login: q.OWNER }, labels: [], head: { ref: `b${p.number}`, sha: p.head, repo: { full_name: `${q.OWNER}/${repo}` } }, base: { ref: 'develop' } }));
  const login = () => (...args) => {
    const url = args[1];
    if (url === 'user') return JSON.stringify({ login: q.OWNER });
    if (url.includes('pulls?')) return JSON.stringify([url.includes(`/${repo}/`) ? prs : []]);
    if (/pulls\/\d+$/.test(url)) return JSON.stringify(prs.find(p => url.endsWith('/' + p.number)));
    if (url.includes('/contents/')) return '';
    if (url.includes('/files?')) return JSON.stringify([[]]);
    throw Error(url);
  };
  const block = (out, n) => out.text.split(`${repo}#${n}  `)[1].split(/\n(?=[^ \n])/)[0];
  develop = 'unavailable'; code = 2; text = 'clone failed'; await checkAll(deps);
  let out = await waiting({ dir, login });
  assert.match(out.text, /check could not run since .*clone failed/);
  assert.match(block(out, 123), /clashes with/); assert.match(block(out, 45), /clashes with/);
  assert.doesNotMatch(block(out, 12), /clashes with/); assert.doesNotMatch(block(out, 9), /clashes with/);
  prs.find(p => p.number === 123).head.sha = 'changed'; out = await waiting({ dir, login });
  assert.doesNotMatch(block(out, 123), /clashes with/);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('clashes: ok');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
