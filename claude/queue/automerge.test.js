// node claude/queue/automerge.test.js
require('./test-home');
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const q = require('./queue');
const { automerge } = require('./automerge');

const O = q.OWNER;
const pr = (number, over = {}) => ({ number: number + 100, state: 'OPEN', isDraft: false, isCrossRepository: false, author: { login: O },
  headRefName: `PG-${number}-x`, headRefOid: `head${number}`, baseRefName: 'develop', updatedAt: '1', repository: { nameWithOwner: `${O}/party-games` },
  baseRef: { target: { oid: 'dev1' } }, commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] }, ...over });

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automerge-'));
  const issues = {}, merged = [], sent = [];
  let result = () => ({ result: 'refused', reason: 'no verdict' });
  const worker = (number, over = {}, issue = {}) => {
    issues[number] = { prs: [pr(number)], blockers: [], ...issue };
    return [`party-games#${number}`, { finished: true, ...over }];
  };
  const state = over => fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ on: true, ...over }));
  const login = () => (...args) => {
    const number = /issue\(number: (\d+)\)/.exec(args.join(' '))[1];
    const { prs, blockers } = issues[number];
    return JSON.stringify({ data: { repository: { issue: { blockedBy: { pageInfo: {}, nodes: blockers }, closedByPullRequestsReferences: { pageInfo: {}, nodes: prs } } } } });
  };
  const once = async () => {
    merged.length = 0;
    await automerge({ dir, login, log: () => {}, send: async texts => { sent.push(...texts); return []; },
      merge: async spec => { merged.push(spec); return result(spec); } });
    return [...merged];
  };

  // Only the PR of a finished worker's own issue, and only one that is plainly the queue's.
  const workers = Object.fromEntries([
    worker(1),
    worker(2, {}, { prs: [pr(2, { author: { login: 'stranger' } })] }),
    worker(3, {}, { prs: [pr(3, { isCrossRepository: true })] }),
    worker(4, {}, { prs: [pr(4, { baseRefName: 'main' })] }),
    worker(5, {}, { prs: [pr(5, { headRefName: 'fix-5-manual' })] }),
    worker(6, { finished: false }),
    worker(7, { reportedBlocked: true }),
    worker(8, {}, { blockers: [{ state: 'OPEN' }] }),
    worker(9, {}, { prs: [pr(9, { isDraft: true })] }),
    worker(10, {}, { prs: [pr(10, { commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] } })] }),
    worker(11, {}, { prs: [pr(11), pr(12)] }),
    worker(12, { handedOff: true }),
  ]);
  issues[99] = { prs: [pr(99)], blockers: [] }; // an open PR on an issue no worker had
  state({ workers });
  assert.deepStrictEqual(await once(), ['party-games#101']);
  assert.deepStrictEqual(sent, ['queue: party-games#101: refused: no verdict']);

  // A refusal is not tried or reported again until something changes, even though merge() itself moved updatedAt.
  assert.deepStrictEqual(await once(), []);
  result = () => { issues[1].prs[0].updatedAt = '2'; return { result: 'refused', reason: 'no verdict' }; };
  issues[1].prs[0].baseRef.target.oid = 'dev2';
  assert.deepStrictEqual(await once(), ['party-games#101']);
  assert.deepStrictEqual(await once(), []);
  assert.strictEqual(sent.length, 1);

  // Paused, off, the timer not on, or taken by the owner: nothing is tried.
  issues[1].prs[0].headRefOid = 'new';
  for (const over of [{ workers, paused: true }, { workers, on: false }, { workers, taken: ['party-games#1'] }]) {
    state(over);
    assert.deepStrictEqual(await once(), []);
  }
  state({ workers });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ automerge: { 'party-games': false } }));
  assert.deepStrictEqual(await once(), []);
  fs.rmSync(path.join(dir, 'settings.json'));

  // develop moving during the check is not mistaken for tried. Turned off during the check: merge() is told.
  result = () => { issues[1].prs[0].baseRef.target.oid = 'dev3'; return { result: 'refused', reason: 'develop moved' }; };
  assert.deepStrictEqual(await once(), ['party-games#101']);
  result = () => ({ result: 'refused', reason: 'develop moved' });
  assert.deepStrictEqual(await once(), ['party-games#101']);
  issues[1].prs[0].headRefOid = 'newer';
  const before = sent.length;
  await automerge({ dir, login, log: () => {}, send: async texts => { sent.push(...texts); return []; }, merge: async (spec, { stillWanted }) => {
    assert.strictEqual(stillWanted(), true);
    state({ workers, paused: true });
    assert.strictEqual(stillWanted(), false);
    return { result: 'refused', reason: 'paused' };
  } });
  assert.strictEqual(sent.length, before);
  state({ workers });
  assert.deepStrictEqual(await once(), ['party-games#101']); // and tried again once resumed

  // A reviewer with no verdict, or GitHub failing, is tried again after an hour. Neither forgets an unknown result.
  let clock = 0;
  const later = async (hours, over = {}) => {
    merged.length = 0;
    clock += hours * 60 * 60 * 1000 + 1;
    await automerge({ dir, login, log: () => {}, now: () => clock, send: async () => [],
      merge: async spec => { merged.push(spec); return result(spec); }, ...over });
    return [...merged];
  };
  issues[1].prs[0].headRefOid = 'third';
  result = () => ({ result: 'refused', reason: 'no Gemini review of head third: Gemini is down' });
  assert.deepStrictEqual(await later(1), ['party-games#101']);
  assert.deepStrictEqual(await later(0), []);
  assert.deepStrictEqual(await later(1), ['party-games#101']);
  result = () => ({ result: 'unknown', reason: 'no answer to the merge' });
  assert.deepStrictEqual(await later(1), ['party-games#101']);
  const down = () => () => { throw new Error('GitHub is down'); };
  issues[1].prs[0].updatedAt = '9';
  assert.deepStrictEqual(await later(1, { login: down }), []);
  assert.deepStrictEqual(await later(1), []);

  result = () => ({ result: 'merged', reason: 'at new' });
  issues[1].prs[0].headRefOid = 'new';
  assert.deepStrictEqual(await once(), ['party-games#101']);
  assert.strictEqual(sent.at(-1), 'queue: party-games#101: merged');
  // A slow clash check holds its own lock, after the merge message has been sent.
  fs.rmSync(path.join(dir, 'automerge.json'));
  const originalLock = q.lock, held = new Set(), events = [];
  q.lock = async port => {
    if (held.has(port)) throw Error('busy');
    held.add(port); return { close: () => held.delete(port) };
  };
  let started, release;
  const checking = new Promise(resolve => { started = resolve; });
  const finish = new Promise(resolve => { release = resolve; });
  issues[1].prs[0].headRefOid = 'concurrent1';
  const opts = { dir, login, log: () => {}, send: async messages => { events.push(...messages); return []; },
    merge: async spec => { events.push(`merge ${spec}`); return { result: 'merged' }; },
    openPrs: () => ({ develop: 'concurrent', included: [{ number: 1, head: 'a' }] }),
    together: async () => { events.push('check'); started(); await finish; return { code: 0, text: 'ok', develop: 'concurrent', included: [{ number: 1, head: 'a' }] }; } };
  try {
    const first = automerge(opts); await checking;
    assert(events.indexOf('queue: party-games#101: merged') < events.indexOf('check'));
    assert(!held.has(47613)); assert(held.has(47614));
    issues[1].prs[0].headRefOid = 'concurrent2';
    await automerge(opts);
    assert.strictEqual(events.filter(e => e === 'merge party-games#101').length, 2);
    assert.strictEqual(events.filter(e => e === 'check').length, 1);
    release(); await first;
  } finally { release(); q.lock = originalLock; }

  // Check output stays in the merge result; notifications contain only a short first line.
  issues[1].prs[0].headRefOid = 'failure';
  const reason = `check failed: ${'x'.repeat(400)}\n${'check output '.repeat(300)}`;
  result = () => ({ result: 'refused', reason });
  let lines;
  await automerge({ dir, login, log: () => {}, send: async texts => { sent.push(...texts); return []; },
    merge: async () => result() }).then(out => { lines = out; });
  assert.strictEqual(lines[0], `party-games#101: refused: ${reason}`);
  assert.strictEqual(sent.at(-1), `queue: ${lines[0].split('\n')[0].slice(0, 300)}`);
  assert.ok(!sent.at(-1).includes('check output'));
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('automerge: ok');
}
main();
