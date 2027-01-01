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
    return [`party-games#${number}`, { name: `q-party-games-${number}`, finished: true, ...over }];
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
    // The workers' bot (#114), and a person who only has its name.
    worker(13, {}, { prs: [pr(13, { author: { login: 'sw-factory-worker', __typename: 'Bot' } })] }),
    worker(14, {}, { prs: [pr(14, { author: { login: 'sw-factory-worker', __typename: 'User' } })] }),
  ]);
  issues[99] = { prs: [pr(99)], blockers: [] }; // an open PR on an issue no worker had
  state({ workers });
  assert.deepStrictEqual(await once(), ['party-games#101', 'party-games#113']);
  assert.deepStrictEqual(sent, ['queue: party-games#101: refused: no verdict', 'queue: party-games#113: refused: no verdict']);
  delete workers['party-games#13'];
  delete workers['party-games#14'];
  sent.length = 1;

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
  issues[1].prs[0].headRefOid = 'broken-dev';
  result = () => ({ result: 'refused', reason: 'develop is broken: only the fix for an urgent bug merges until it is green' });
  assert.deepStrictEqual(await later(1), ['party-games#101']);
  assert.deepStrictEqual(await later(0), []);
  assert.deepStrictEqual(await later(1), ['party-games#101']);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'automerge.json'), 'utf8')).seen['party-games#1'];
  assert.deepStrictEqual([saved.head, saved.result], ['broken-dev', 'refused']); // what the board reads
  // A moved develop does not wait out the hour.
  issues[1].prs[0].baseRef.target.oid = 'dev-fixed';
  assert.deepStrictEqual(await later(0), ['party-games#101']);
  assert.deepStrictEqual(await later(0), []);
  // An error after that refusal waits the hour again, even once develop has moved.
  result = () => ({ result: 'refused', reason: 'develop is broken: only the fix for an urgent bug merges until it is green' });
  issues[1].prs[0].baseRef.target.oid = 'dev-broken-again';
  assert.deepStrictEqual(await later(1), ['party-games#101']);
  issues[1].prs[0].baseRef.target.oid = 'dev-moved';
  const failing = () => () => { throw new Error('GitHub is down'); };
  await later(0, { login: failing });
  result = () => { throw new Error('boom'); };
  assert.strictEqual((await later(0)).length, 0);
  assert.deepStrictEqual(await later(0), []);
  result = () => ({ result: 'unknown', reason: 'no answer to the merge' });
  assert.deepStrictEqual(await later(1), ['party-games#101']);
  const down = () => () => { throw new Error('GitHub is down'); };
  issues[1].prs[0].updatedAt = '9';
  assert.deepStrictEqual(await later(1, { login: down }), []);
  assert.deepStrictEqual(await later(1), []);

  // Changes asked for by the queue's own review go back to a worker once per PR, and only for that refusal.
  const { fixRound } = require('./workers');
  const read = () => q.readState(dir);
  const real = (key, spec, findings, d) => fixRound(key, spec, findings, { ...d, log: () => {} });
  const fixing = over => later(2, { fixRound: real, send: async texts => { sent.push(...texts); return []; }, ...over });
  const fixable = { result: 'refused', reason: 'Claude says "changes needed"', fix: true, findings: 'Claude:\n1. a bug' };
  issues[1].prs[0].headRefOid = 'fourth';
  result = () => ({ ...fixable, fix: undefined });
  await fixing();
  assert.ok(!read().workers['party-games#1'].handedOff && !read().fixed.length, 'an owner\'s merge starts nothing');
  issues[1].prs[0].headRefOid = 'fifth';
  result = () => fixable;
  // A crash after the findings file, before the state: nothing is used up, and it is tried again.
  assert.deepStrictEqual(await fixing({ fixRound: async () => { throw new Error('killed'); } }), ['party-games#101']);
  assert.ok(read().workers['party-games#1'].finished && !read().fixed.length);
  // The owner stopped it: the refusal is reported as it is, and no round is used.
  issues[1].prs[0].headRefOid = 'fifth-b';
  state({ workers: { ...workers, 'party-games#1': { ...workers['party-games#1'], stopped: true } } });
  await fixing();
  assert.match(sent.at(-1), /changes needed.*No fix round: its worker was stopped/);
  assert.ok(!read().fixed.length);
  issues[1].prs[0].headRefOid = 'fifth-c';
  state({ workers });
  // Paused or taken while the reviews ran.
  for (const over of [{ paused: true }, { taken: ['party-games#1'] }]) {
    result = () => { state({ workers, ...over }); return fixable; };
    await fixing();
    assert.ok(read().workers['party-games#1'].finished && !read().fixed.length);
    state({ workers });
  }
  // Paused, or turned off for this repo, while the fix round waits for the queue's lock: silent, and nothing is used up.
  result = () => fixable;
  const settingsFile = path.join(dir, 'settings.json');
  const settingsWere = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, 'utf8') : '{}';
  for (const change of [() => state({ workers, paused: true }), () => state({ workers, on: false }),
    () => fs.writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(settingsWere), automerge: { 'party-games': false } }))]) {
    const before = sent.length;
    await fixing({ fixRound: (...args) => { change(); return real(...args); } });
    assert.ok(read().workers['party-games#1'].finished && !read().fixed.length && sent.length === before);
    state({ workers });
    fs.writeFileSync(settingsFile, settingsWere);
  }
  state({ workers: { ...workers, 'party-games#1': { ...workers['party-games#1'], parked: true } } }); // was asked to hand off, but finished
  await fixing();
  assert.ok(!read().workers['party-games#1'].parked);
  assert.match(sent.at(-1), /changes needed.*Sent back to a worker for one fix round/);
  const sentBack = read();
  assert.deepStrictEqual(sentBack.fixed, ['party-games#101']);
  assert.ok(sentBack.workers['party-games#1'].handedOff && sentBack.workers['party-games#1'].fix && !sentBack.workers['party-games#1'].finished);
  assert.deepStrictEqual(await fixing(), [], 'not merged while it waits for its worker');
  // The worker finished and the review still asks for changes: no second round.
  state({ ...sentBack, workers });
  issues[1].prs[0].headRefOid = 'sixth';
  assert.deepStrictEqual(await fixing(), ['party-games#101']);
  assert.match(sent.at(-1), /Its one automatic fix round is used/);
  assert.ok(read().workers['party-games#1'].finished && !read().workers['party-games#1'].handedOff);
  for (const over of [{ failed: true }, { stopped: true }, { cleaned: true }, { reportedBlocked: true }, { finished: false }]) {
    state({ workers: { 'party-games#1': { name: 'q-party-games-1', finished: true, ...over } } });
    assert.strictEqual((await real('party-games#1', 'party-games#101', 'x', { dir })).ok, false);
    assert.deepStrictEqual(read().fixed, []);
  }
  state({ workers });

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

  // Once retargeted, only the typed stale-CI refusal may refresh CI, once per PR head.
  const stacked = issues[1].prs[0], patches = [];
  const stale = '.github/workflows/ci.yml ran before the base branch changed; close and reopen the PR';
  let failPatch;
  const refreshLogin = () => (...args) => {
    if (args[1] !== `repos/${O}/party-games/pulls/101`) return login()(...args);
    const [method, verb, field, value] = args.slice(2);
    assert.deepStrictEqual([method, verb, field], ['-X', 'PATCH', '-f']);
    patches.push(value);
    if (value === failPatch) throw new Error('GitHub refused the update');
    stacked.state = value === 'state=closed' ? 'CLOSED' : 'OPEN';
    return '{}';
  };
  const refresh = () => later(0, { login: refreshLogin, send: async texts => { sent.push(...texts); return []; } });
  const completed = { state: 'CLOSED', stateReason: 'COMPLETED' };
  stacked.headRefOid = 'stacked';
  stacked.baseRefName = 'PG-2';
  issues[1].blockers = [{ state: 'OPEN' }];
  result = () => ({ result: 'refused', reason: stale, staleCiHead: stacked.headRefOid });
  assert.deepStrictEqual(await refresh(), []);
  issues[1].blockers = [completed];
  assert.deepStrictEqual(await refresh(), []); // still on the stack branch
  stacked.baseRefName = 'develop';
  for (const blocker of [{ state: 'OPEN' }, { state: 'CLOSED', stateReason: 'NOT_PLANNED' }]) {
    issues[1].blockers = [blocker];
    assert.deepStrictEqual(await refresh(), []);
  }
  issues[1].blockers = [completed];
  result = () => ({ result: 'refused', reason: stale }); // text by itself is insufficient
  assert.deepStrictEqual(await refresh(), ['party-games#101']);
  assert.deepStrictEqual(patches, []);
  stacked.updatedAt = 'retargeted';
  result = () => ({ result: 'refused', reason: stale, staleCiHead: 'old-head' });
  assert.deepStrictEqual(await refresh(), ['party-games#101']);
  assert.deepStrictEqual(patches, []);
  stacked.updatedAt = 'retargeted-again';
  result = () => {
    issues[1].blockers = [{ state: 'OPEN' }];
    return { result: 'refused', reason: stale, staleCiHead: stacked.headRefOid };
  };
  await refresh();
  assert.deepStrictEqual(patches, []);
  issues[1].blockers = [completed];
  result = () => ({ result: 'refused', reason: stale, staleCiHead: stacked.headRefOid });
  assert.deepStrictEqual(await refresh(), ['party-games#101']);
  assert.deepStrictEqual(patches, ['state=closed', 'state=open']);
  assert.match(sent.at(-1), /closed and reopened to run CI against develop/);
  await refresh();
  assert.strictEqual(patches.length, 2);
  result = () => ({ result: 'merged', reason: 'fresh CI' });
  assert.deepStrictEqual(await refresh(), ['party-games#101']);

  for (const value of ['state=closed', 'state=open']) {
    stacked.headRefOid = value;
    failPatch = value;
    patches.length = 0;
    result = () => ({ result: 'refused', reason: stale, staleCiHead: stacked.headRefOid });
    await refresh();
    assert.deepStrictEqual(patches, value === 'state=closed' ? ['state=closed'] : ['state=closed', 'state=open']);
    assert.match(sent.join('\n'), value === 'state=closed' ? /could not close the PR/ : /could not be reopened: reopen it/);
    failPatch = undefined;
    await refresh(); // a PR left closed is reopened by the next run, and only then
    assert.deepStrictEqual(patches.slice(1), value === 'state=closed' ? [] : ['state=open', 'state=open']);
    assert.strictEqual(stacked.state, 'OPEN');
  }
  patches.length = 2;
  stacked.headRefOid = 'stacked';
  await refresh();
  assert.strictEqual(patches.length, 2, 'returning to a previous head does not get another refresh');
  // A stacked worker's PR waits until the blocker's PR is merged, even with the blocker issue closed.
  let mergedAt = null;
  const blockerLogin = () => (...args) => args[1] === `repos/${O}/party-games/pulls/7` ? JSON.stringify({ merged_at: mergedAt }) : refreshLogin()(...args);
  const stacks = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  stacks.workers['party-games#1'].stack = { blocker: 6, pr: 7, branch: 'PG-6' };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(stacks));
  stacked.headRefOid = 'waiting';
  result = () => ({ result: 'merged', reason: 'ok' });
  assert.deepStrictEqual(await later(0, { login: blockerLogin }), []);
  mergedAt = '2027-01-01T00:00:00Z';
  assert.deepStrictEqual(await later(0, { login: blockerLogin }), ['party-games#101']);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('automerge: ok');
}
main();
