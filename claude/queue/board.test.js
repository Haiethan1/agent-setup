require('./test-home');
// node claude/queue/board.test.js
const assert = require('assert');
const { column } = require('./board');
const ready = { status: 'Ready' };
for (const [issue, facts, expected] of [
  [{ status: 'Not approved' }, {}, 'not approved'],
  [ready, {}, 'queued'],
  [ready, { working: true }, 'working'],
  [ready, { waiting: true }, 'waiting on the owner'],
  [ready, { merged: true }, 'merged'],
  [ready, { inMain: true }, 'included in main'],
  [{ status: 'Blocked', why: 'blocked by r#2' }, {}, 'queued'],
  [{ status: 'Held', why: 'held' }, {}, 'waiting on the owner'],
  [{ status: 'Not approved' }, { working: true }, 'working'],
  [ready, { working: true, waiting: true }, 'waiting on the owner'],
  [ready, { working: true, waiting: true, merged: true }, 'merged'],
  [ready, { working: true, waiting: true, merged: true, inMain: true }, 'included in main'],
]) assert.strictEqual(column(issue, facts), expected);
console.log('board classification passed');

const { releaseState } = require('./board');
const pr = (oid, baseRefName = 'develop') => ({ state: 'MERGED', baseRefName, mergeCommit: oid && { oid } });
assert.deepStrictEqual(releaseState([], new Set()), { merged: true, reason: 'closed without a PR' });
assert.deepStrictEqual(releaseState([pr('a')], null), { merged: true, reason: 'could not tell whether it is in main' });
assert.deepStrictEqual(releaseState([pr(null)], new Set()), { merged: true, reason: 'could not tell whether it is in main' });
assert.deepStrictEqual(releaseState([pr('a')], new Set(['a'])), { merged: true });
assert.deepStrictEqual(releaseState([pr('a'), pr('b')], new Set(['b'])), { merged: true });
assert.deepStrictEqual(releaseState([pr('a')], new Set()), { inMain: true });
// Merged into another PR's branch: not proof that it reached develop.
assert.deepStrictEqual(releaseState([pr('a', 'other-branch')], new Set()), { merged: true, reason: 'could not tell whether it is in main' });

const { readBoard } = require('./board');
function boardFixture(mode) {
  const issue = { number: 1, state: 'CLOSED', closedByPullRequestsReferences: { nodes: [] } };
  const q = {
    OWNER: 'owner', REPOS: { bad: {}, good: {} }, firstLine: e => e.message,
    readRepo: (run, name) => { if (name === 'bad') throw Error('offline'); return { release: { list: [1] }, issues: [issue] }; },
    plan: () => ({ judged: [{ key: 'good#1', number: 1, title: 'title', listed: true, status: 'Merged', why: 'closed' }] }),
    api: () => mode === 'graphql-error' ? { errors: [{ message: 'failed' }] } : ({ data: { repository: { i1: { closedByPullRequestsReferences: { pageInfo: { hasNextPage: mode === 'next-page' }, nodes: [{ ...pr('a'), repository: { nameWithOwner: mode === 'foreign' ? 'owner/other' : 'owner/good' } }] } } } } }),
    pages: () => [[]], resume: () => {},
  };
  const login = () => (...args) => {
    if (args[0] === 'pr') return '[]';
    if (mode === 'failure') throw Error('compare offline');
    return JSON.stringify(mode === 'ahead' ? [{ ahead_by: 1, commits: [{ sha: 'a' }] }] : [{ ahead_by: mode === 'mismatch' ? 2 : 0, commits: [] }]);
  };
  return readBoard({}, { q, login, waiting: {} });
}
for (const mode of ['failure', 'mismatch']) {
  const [bad, good] = boardFixture(mode);
  assert.match(bad.error, /offline/);
  assert.strictEqual(good.lastRelease, null);
  assert.strictEqual(good.items[0].column, 'merged');
  assert.strictEqual(good.items[0].reason, 'could not tell whether it is in main');
  assert.strictEqual(good.partial, true); // read again sooner
}
assert.strictEqual(boardFixture('complete')[1].partial, false);
assert.deepStrictEqual([boardFixture('complete')[1].items[0].column, boardFixture('complete')[1].items[0].reason], ['included in main', '']);
assert.strictEqual(boardFixture('mismatch')[1].ahead, 2);
assert.strictEqual(boardFixture('foreign')[1].items[0].reason, 'could not tell whether it is in main');
assert.strictEqual(boardFixture('ahead')[1].partial, false);
assert.strictEqual(boardFixture('ahead')[1].items[0].column, 'merged');
assert.strictEqual(boardFixture('ahead')[1].items[0].reason, '');
assert.match(boardFixture('graphql-error')[1].error, /could not read closing PRs/);
assert.match(boardFixture('next-page')[1].error, /could not read all closing PRs/);

// A real queue plan decides whether a handed-off fix can run; live state can change after the read.
{
  const real = require('./queue'), { mergeWorkers } = require('./board');
  const key = 'repo#1', approved = '2026-01-01T00:00:00Z';
  const issue = { number: 1, title: 'Fix', state: 'OPEN', stateReason: null, labels: { nodes: [{ name: 'agent:developing' }] },
    timelineItems: { nodes: [] }, renames: { nodes: [] }, lastEditedAt: null, subIssues: { totalCount: 0 },
    assignees: { nodes: [] }, blockedBy: { nodes: [] }, closedByPullRequestsReferences: { nodes: [] } };
  const repo = { name: 'repo', release: { list: [1] }, issues: [issue] };
  const q = { ...real, REPOS: { repo: {} }, readSettings: () => ({}), readRepo: () => repo, pages: () => [[]],
    api: () => ({ data: { repository: { i1: { closedByPullRequestsReferences: { pageInfo: {}, nodes: [ { ...pr('a'), repository: { nameWithOwner: `${real.OWNER}/repo` } } ] } } } } }) };
  const login = () => (...args) => args[0] === 'pr' ? '[]' : '[{"ahead_by":0,"commits":[]}]';
  const state = () => ({ on: true, paused: false, pausedRepos: [], taken: [], held: {}, handoff: {}, workers: { [key]: { fix: true, handedOff: true, approved } } });
  const read = s => { const result = readBoard(s, { q, login, waiting: {} })[0]; assert.ifError(result.error); return result.items[0]; };
  assert.equal(read(state()).column, 'working');
  issue.lastEditedAt = '2026-01-02T00:00:00Z';
  assert.match(read(state()).reason, /text changed after approval.*remove and add agent:ready/);
  assert.equal(read(state()).column, 'waiting on the owner');
  issue.lastEditedAt = null;
  issue.labels.nodes.push({ name: 'needs-owner' });
  assert.match(read(state()).reason, /labelled needs-owner/);
  issue.labels.nodes.pop();
  issue.blockedBy.nodes.push({ number: 2, state: 'OPEN', repository: { name: 'repo' } });
  assert.match(read(state()).reason, /blocked by repo#2/);
  issue.blockedBy.nodes.pop();
  issue.assignees.nodes.push({ login: 'someone-else' });
  assert.match(read(state()).reason, /assigned to someone-else/);
  issue.assignees.nodes.pop();
  const cases = [
    [s => { s.workers[key].parked = true; }, /queue start repo#1/, 'start'],
    [s => { s.on = false; }, /Queue is off/, 'start'],
    [s => { s.paused = true; }, /queue resume/, 'issue'],
    [s => { s.pausedRepos.push('repo'); }, /queue resume repo/, 'issue'],
    [s => { s.held[key] = 'manual check'; }, /queue retry repo#1/, 'issue'],
    [s => { s.taken.push(key); }, /Taken by you/, 'start'],
  ];
  for (const [change, reason, action] of cases) {
    const s = state(); change(s);
    const item = read(s);
    assert.equal(item.column, 'waiting on the owner'); assert.match(item.reason, reason); assert.equal(item.action, action);
    const cached = [{ name: 'repo', items: [{ key, column: 'working' }] }];
    const merged = mergeWorkers(cached, [{ key, liveStatus: 'working' }], s)[0].items[0];
    assert.equal(merged.column, 'waiting on the owner'); assert.match(merged.reason, reason); assert.equal(merged.action, action);
  }
  const running = state(); running.on = false; delete running.workers[key].handedOff;
  assert.equal(read(running).column, 'working');
  issue.state = 'CLOSED';
  for (const s of [state(), { ...state(), workers: { [key]: { fix: true, handedOff: true, stopped: true } } }]) {
    const item = read(s);
    assert.equal(item.column, 'included in main'); assert.equal(item.action, null);
    assert.equal(mergeWorkers([{ name: 'repo', items: [item] }], [{ key, liveStatus: 'working' }], s)[0].items[0].column, 'included in main');
  }
}

// Open issues, judged by the queue's real rules.
{
  const real = require('./queue'), at = '2026-01-01T00:00:00Z';
  const labelled = names => ({ labels: { nodes: names.map(name => ({ name })) }, timelineItems: { nodes: names.map(name => ({ createdAt: at, actor: { login: real.OWNER }, label: { name, updatedAt: at } })) } });
  const issue = (number, names, over = {}) => ({ number, title: `t${number}`, state: 'OPEN', stateReason: null, ...labelled(names), subIssues: { totalCount: 0 }, assignees: { nodes: [] },
    blockedBy: { nodes: [] }, closedByPullRequestsReferences: { nodes: [] }, lastEditedAt: null, renames: { nodes: [] }, ...over });
  const withPr = (n, repo = 'party-games') => ({ closedByPullRequestsReferences: { nodes: [{ number: n, state: 'OPEN', repository: { nameWithOwner: `${real.OWNER}/${repo}` } }] } });
  const issues = [
    issue(1, ['agent:developing'], withPr(101)), // handed off: goes back to a worker
    issue(2, ['agent:developing'], withPr(102)), // a worker has it
    issue(3, ['agent:reviewing'], withPr(103)), // finished
    issue(4, ['agent:ready'], { blockedBy: { nodes: [{ number: 2, state: 'OPEN', repository: { name: 'party-games' } }] } }),
    issue(5, [], { state: 'CLOSED', stateReason: 'NOT_PLANNED' }),
    issue(6, [], { subIssues: { totalCount: 2 } }),
    issue(7, ['agent:developing'], withPr(102)), // stopped by hand: the label stays
    issue(8, ['agent:reviewing'], withPr(103, 'ValorantApp')), // another repo's PR of that number
    issue(9, ['agent:ready']), // stopped, then approved again: the timer still skips it
    issue(10, ['agent:ready']), // finished, then approved again: the same
    issue(11, ['agent:developing'], withPr(101)), // asked to hand off and parked
    issue(12, ['agent:reviewing'], withPr(103, 'ValorantApp')), // stopped, with a PR
    issue(13, ['agent:developing']), // finished without an open PR
    issue(14, ['agent:ready'], { blockedBy: { nodes: [{ number: 2, state: 'OPEN', repository: { name: 'party-games' } }] } }),
    issue(15, ['agent:reviewing'], withPr(103, 'ValorantApp')), // stopped and finished
    issue(16, ['agent:developing'], { ...withPr(101), blockedBy: { nodes: [{ number: 2, state: 'OPEN', repository: { name: 'party-games' } }] } }),
    issue(17, ['agent:ready'], { blockedBy: { nodes: [{ number: 2, state: 'OPEN', repository: { name: 'party-games' } }] } }),
    issue(18, ['agent:ready', 'agent:developing']), // finished, then approved again after it ended: the timer starts it
    issue(19, ['agent:ready'], { blockedBy: { nodes: [{ number: 2, state: 'OPEN', repository: { name: 'party-games' } }] } }), // the same, waiting for another issue
  ];
  const prs = [101, 102, 103].map(number => ({ number, draft: true, body: '## Needs the owner\n   \nlook at it' }));
  const q = { ...real, REPOS: { 'party-games': {} }, readRepo: () => ({ name: 'party-games', release: { list: issues.map(i => i.number) }, issues }), pages: () => [prs],
    api: () => ({ data: { repository: { i5: { closedByPullRequestsReferences: { pageInfo: { hasNextPage: false }, nodes: [] } } } } }) };
  const state = { held: {}, taken: [], handoff: {}, workers: { 'party-games#1': { handedOff: true, approved: at }, 'party-games#2': { approved: at }, 'party-games#3': { finished: true }, 'party-games#7': { stopped: true, approved: at }, 'party-games#8': { finished: true },
    'party-games#9': { stopped: true }, 'party-games#10': { finished: true }, 'party-games#11': { handedOff: true, parked: true, approved: at }, 'party-games#12': { stopped: true }, 'party-games#13': { finished: true }, 'party-games#14': { stopped: true }, 'party-games#15': { stopped: true, finished: true },
    'party-games#16': { handedOff: true, approved: at }, 'party-games#17': { finished: true }, 'party-games#18': { finished: true, ended: '2025-12-31T00:00:00Z' }, 'party-games#19': { finished: true, ended: '2025-12-31T00:00:00Z' } } };
  const login = () => (...args) => args[0] === 'pr' ? '[{"mergedAt":"2026-01-02"},{"mergedAt":"2026-01-03"},{"mergedAt":null}]' : '[{"ahead_by":0,"commits":[]}]';
  const [board] = readBoard(state, { q, login, waiting: { ...require('./waiting'), whyFacts: () => [] } });
  assert.ok(!board.error, board.error);
  assert.deepStrictEqual(Object.fromEntries(board.items.map(i => [i.key.split('#')[1], i.column])), { 1: 'queued', 2: 'working', 3: 'waiting on the owner', 4: 'queued', 7: 'waiting on the owner', 8: 'working',
    9: 'waiting on the owner', 10: 'waiting on the owner', 11: 'waiting on the owner', 12: 'waiting on the owner', 13: 'waiting on the owner', 14: 'waiting on the owner', 15: 'waiting on the owner', 16: 'queued', 17: 'waiting on the owner', 18: 'queued', 19: 'queued' });
  for (const n of [9, 10, 11, 12]) assert.match(board.items.find(i => i.key.endsWith(`#${n}`)).reason, /queue start party-games#/);
  assert.match(board.items.find(i => i.key.endsWith('#7')).reason, /^stopped: /);
  assert.match(board.items.find(i => i.key.endsWith('#3')).reason, /; look at it$/);
  assert.strictEqual(board.lastRelease, '2026-01-03');
  const [realWaitingBoard] = readBoard(state, { q, login, waiting: require('./waiting') });
  assert.ok(!realWaitingBoard.error, realWaitingBoard.error);
  assert.strictEqual(realWaitingBoard.items.find(i => i.key.endsWith('#16')).column, 'queued');
  assert.match(realWaitingBoard.items.find(i => i.key.endsWith('#3')).reason, /draft/);
  assert.match(realWaitingBoard.items.find(i => i.key.endsWith('#3')).reason, /look at it/);
}
assert.strictEqual(typeof require('./waiting').whyFacts, 'function');

// Presentation does not infer readiness from PR comments or unknown checks.
{
  const { presentation } = require('./board');
  const passing = { facts: [], status: [], recorded: [['Claude', { ok: true }], ['Gemini', { ok: true }]] };
  assert.strictEqual(presentation({}, { codex: true }, null, passing).agent, 'Codex');
  assert.strictEqual(presentation({ gemini: true }, {}, null, passing).agent, 'Gemini');
  assert.strictEqual(presentation({}, null, null, passing).agent, null);
  assert.strictEqual(presentation({}, { started: '2026-01-01' }, null, passing).since, '2026-01-01');
  assert.strictEqual(presentation({}, { failed: true }, null, passing).action, 'start');
  assert.strictEqual(presentation({}, { stopped: true }, null, passing).column, 'waiting on the owner');
  assert.strictEqual(presentation({ held: 'twice' }, {}, null, passing).column, 'waiting on the owner');
  assert.match(presentation({}, {}, { status: 'blocked' }, passing).reason, /terminal/);
  assert.strictEqual(presentation({}, { reportedBlocked: true }, null, passing).action, 'answer');
  assert.strictEqual(presentation({}, {}, null, { ...passing, status: ['CI could not be read'] }).column, 'in review');
  assert.strictEqual(presentation({}, {}, null, { ...passing, recorded: [] }).column, 'in review');
  assert.strictEqual(presentation({}, {}, null, {}).column, 'in review');
  assert.strictEqual(presentation({}, { finished: true }, null, { ...passing, asked: 'owner must decide' }).column, 'waiting on the owner');
  assert.strictEqual(presentation({}, { finished: true }, null, { ...passing, facts: ['owner must merge'] }).column, 'waiting on the owner');
  assert.strictEqual(presentation({}, { finished: true }, null, passing).column, 'ready to merge');
  assert.doesNotMatch(presentation({}, {}, null, passing).reason, /queue merges it next/i);
  assert.strictEqual(presentation({}, {}, null, { ...passing, recorded: [['Claude', { ok: true }], ['Codex', { ok: false }]] }).column, 'in review');
}

// Worker-only issues survive the union and blocked terminals never invent a GitHub question.
{
  const { mergeWorkers } = require('./board');
  const source = [{ name: 'party-games', items: [{ key: 'party-games#2', title: 'Gemini issue', column: 'working', agent: 'Gemini' }] }, { name: 'bad', error: 'offline' }];
  const state = { workers: { 'party-games#1': { failed: true, started: '2026-01-01' }, 'party-games#2': {}, 'bad#3': { stopped: true } } };
  const result = mergeWorkers(source, [{ key: 'party-games#1', stage: 'held' }, { key: 'party-games#2', liveStatus: 'blocked' }, { key: 'bad#3' }], state);
  assert.strictEqual(result[0].items.find(i => i.key.endsWith('#1')), undefined);
  assert.match(result[0].items.find(i => i.key.endsWith('#2')).reason, /terminal on the Mac/);
  assert.strictEqual(result[0].items.find(i => i.key.endsWith('#2')).agent, 'Gemini');
  assert.strictEqual(result[1].error, 'offline');
  assert.strictEqual(source[0].items.length, 1);
  assert.strictEqual(mergeWorkers(null, [], state), null);
}

// If an unlisted worker issue cannot be read, the repository is not presented as empty.
{
  const q = { OWNER: 'owner', REPOS: { repo: {} }, DEPS: {}, firstLine: e => e.message, resume() {},
    readRepo: () => ({ issues: [], release: null }), api: () => ({ errors: ['offline'] }) };
  const [result] = readBoard({ workers: { 'repo#9': { failed: true } } }, { q, login: () => () => '', waiting: {} });
  assert.match(result.error, /worker issues/);
}

// An unlisted held worker is fetched and classified with its actual title.
{
  const issue = { number: 9, title: 'Unlisted work', state: 'OPEN', labels: { nodes: [] }, timelineItems: { nodes: [] },
    assignees: { nodes: [] }, blockedBy: { nodes: [] }, closedByPullRequestsReferences: { nodes: [] } };
  const q = { OWNER: 'owner', REPOS: { repo: {} }, DEPS: {}, firstLine: e => e.message, resume() {},
    readRepo: () => ({ issues: [], release: null }), pages: () => [[]],
    api: () => ({ data: { repository: { i9: issue } } }),
    plan: ([repo]) => ({ judged: repo.issues.map(i => ({ key: 'repo#' + i.number, number: i.number, title: i.title, listed: false, status: 'Held', why: 'held' })) }) };
  const login = () => (...args) => args[0] === 'pr' ? '[]' : '[{"ahead_by":0,"commits":[]}]';
  const [result] = readBoard({ workers: { 'repo#9': { failed: true } }, held: {}, handoff: {} }, { q, login, waiting: {} });
  assert.equal(result.items[0].title, 'Unlisted work');
  assert.equal(result.items[0].column, 'waiting on the owner');
  assert.equal(result.items[0].action, 'start');
}

// Unlisted workers are fetched, and readiness requires readable CI and reviews.
{
  const real = require('./queue'), waiting = require('./waiting');
  const sha = 'a'.repeat(40), owner = real.OWNER, repoName = 'party-games';
  const refs = { nodes: [{ number: 42, state: 'OPEN', repository: { nameWithOwner: `${owner}/${repoName}` } }] };
  const issue = { number: 9, title: 'Unlisted', state: 'OPEN', labels: { nodes: [] }, timelineItems: { nodes: [] }, assignees: { nodes: [] }, blockedBy: { nodes: [] }, closedByPullRequestsReferences: refs };
  const pull = { number: 42, state: 'open', body: '', user: { login: owner }, labels: [], mergeable: true, head: { sha, ref: 'work', repo: { full_name: `${owner}/${repoName}` } }, base: { ref: 'develop' }, html_url: `https://github.com/${owner}/${repoName}/pull/42` };
  const q = { ...real, REPOS: { [repoName]: {} }, readSettings: () => ({}), resume() {}, readRepo: () => ({ issues: [], release: null }), pages: () => [[pull]],
    plan: ([repo]) => ({ judged: repo.issues.map(i => ({ key: `${repoName}#9`, number: i.number, title: i.title, listed: false, status: 'Reviewing' })) }),
    api: (run, endpoint) => endpoint === 'graphql' ? { data: { repository: { i9: issue, p42: { headRefOid: sha, latestOpinionatedReviews: { pageInfo: { hasNextPage: false }, nodes: [] } } } } } : pull };
  const login = () => (...args) => args[0] === 'pr' ? '[]' : args.some(arg => arg.includes('/compare/')) ? '[{"ahead_by":0,"commits":[]}]' : JSON.stringify([{ activity_type: 'branch_creation', after: sha, actor: { login: owner } }]);
  const originalCi = real.checkCi, originalFiles = real.checkFiles;
  try {
    real.checkCi = () => [];
    real.checkFiles = () => {};
    const records = () => ({ Claude: { pr: 42, ok: true }, Gemini: { pr: 42, ok: true } });
    const state = worker => ({ on: true, workers: { [`${repoName}#9`]: worker }, held: {}, handoff: {} });
    const read = (worker, readRecord = records) => readBoard(state(worker), { q, login, waiting, readRecord, workerPr: () => ({ number: 42 }) })[0];
    const failed = read({ failed: true });
    assert.ifError(failed.error);
    assert.equal(failed.items[0].column, 'waiting on the owner');
    assert.equal(failed.items[0].action, 'start');
    const finished = read({ finished: true });
    assert.ifError(finished.error);
    assert.equal(finished.items[0].pr.number, 42);
    assert.equal(finished.items[0].column, 'ready to merge', finished.items[0].reason);
    assert.equal(finished.items[0].reason, 'CI and both reviews passed. The queue merges it next');
    assert.equal(read({ finished: true }, () => ({})).items[0].column, 'in review');
    assert.equal(read({ finished: true }, () => { throw Error('unreadable'); }).items[0].column, 'in review');
    real.checkCi = () => { throw Error('offline'); };
    assert.equal(read({ finished: true }).items[0].column, 'in review');
    real.checkCi = () => [];
    // Every automerge candidate restriction must prevent a scheduled claim.
    q.plan = ([repo]) => ({ judged: repo.issues.map(i => ({ key: `${repoName}#9`, number: i.number, title: i.title, listed: true, status: 'Reviewing' })) });
    const baseState = state({ finished: true });
    const check = (st = baseState, pick = () => ({ number: 42 })) => readBoard(st, { q, login, waiting, readRecord: records, workerPr: pick })[0].items[0];
    for (const variant of [
      { on: false }, { paused: true }, { taken: [`${repoName}#9`] }, { held: { [`${repoName}#9`]: 'held' } },
      ...['cleaned', 'handedOff', 'reportedBlocked'].map(flag => ({ workers: { [`${repoName}#9`]: { finished: true, [flag]: true } } })),
      { workers: {} },
    ]) assert.doesNotMatch(check({ ...baseState, ...variant })?.reason ?? '', /queue merges it next/); // a cleaned unlisted issue has no card
    assert.doesNotMatch(check(baseState, () => null).reason, /queue merges it next/);
    assert.doesNotMatch(check(baseState, () => ({ number: 43 })).reason, /queue merges it next/);
    assert.doesNotMatch(check(baseState, () => { throw Error('offline'); }).reason, /queue merges it next/);
    q.REPOS[repoName].merge = false;
    assert.doesNotMatch(check().reason, /queue merges it next/);
    assert.equal(check().column, 'ready to merge');
    delete q.REPOS[repoName].merge;
    pull.draft = true;
    assert.deepStrictEqual([check().column, check().reason], ['in review', 'Draft PR']);
    delete pull.draft;
    for (const [target, key, value, reason] of [[pull.user, 'login', 'other', /opened by other/], [pull.head.repo, 'full_name', 'other/fork', /from a fork/], [pull.base, 'ref', 'main', /base main, not develop/]]) {
      const original = target[key]; target[key] = value;
      assert.equal(check().column, 'waiting on the owner');
      assert.match(check().reason, reason);
      target[key] = original;
    }
    q.readSettings = () => ({ automerge: { [repoName]: false } });
    assert.doesNotMatch(check().reason, /queue merges it next/);
    q.readSettings = () => ({});
    const fs = require('fs'), path = require('path');
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'board-seen-'));
    q.STATE_DIR = dir;
    try {
      const file = path.join(dir, 'automerge.json');
      for (const result of ['refused', 'unknown']) {
        fs.writeFileSync(file, JSON.stringify({ seen: { [`${repoName}#9`]: { head: sha, result, text: 'merge refused' } } }));
        assert.deepStrictEqual([check().column, check().reason, check().action], ['waiting on the owner', 'merge refused', 'pr']);
        const unlisted = q.readRepo; q.readRepo = () => ({ issues: [issue], release: null });
        assert.equal(check({ ...baseState, workers: {} }).reason, 'merge refused'); // no worker: the listed issue still shows the refusal
        q.readRepo = unlisted;
        for (const worker of [{ handedOff: true, fix: true }, { fix: true }, { finished: true, handedOff: true }]) assert.notEqual(check(state(worker)).reason, 'merge refused');
        assert.equal(check(state({ handedOff: true, fix: true })).column, 'working');
        for (const [flag, reason] of [['stopped', 'Stopped; start again'], ['failed', 'Worker failed; start again']]) {
          const item = check(state({ finished: true, [flag]: true }));
          assert.deepStrictEqual([item.column, item.action], ['waiting on the owner', 'start']);
          assert.ok(item.reason === reason || item.reason.includes('queue start'), item.reason);
        }
      }
      fs.writeFileSync(file, JSON.stringify({ seen: { [`${repoName}#9`]: { head: 'old', result: 'refused', text: 'old' } } }));
      assert.match(check().reason, /queue merges it next/);
      fs.writeFileSync(file, '{broken');
      assert.match(check().reason, /queue merges it next/);
      fs.unlinkSync(file);
      assert.match(check().reason, /queue merges it next/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    const second = { ...pull, number: 43 };
    refs.nodes.push({ number: 43, state: 'OPEN', repository: { nameWithOwner: `${owner}/${repoName}` } });
    q.pages = () => [[pull, second]];
    assert.deepStrictEqual([check().column, check().reason, check().action], ['waiting on the owner', 'more than one open PR; the queue will not merge', 'pr']);
    refs.nodes.pop(); q.pages = () => [[pull]];
    for (const text of ['none', '- N/A.', '* nothing.']) {
      pull.body = `## Needs the owner\n${text}`;
      assert.notEqual(check().column, 'waiting on the owner');
    }
    pull.body = '';
    const originalWhy = waiting.whyFacts;
    waiting.whyFacts = () => ['already sent back once for an automatic fix round'];
    try { assert.notEqual(check().column, 'waiting on the owner'); } finally { waiting.whyFacts = originalWhy; }
    q.plan = ([repo]) => ({ judged: repo.issues.map(i => ({ key: `${repoName}#9`, number: i.number, title: i.title, listed: false, status: 'Reviewing' })) });
    issue.state = 'CLOSED';
    assert.equal(read({ finished: true }).items.length, 0);
  } finally { real.checkCi = originalCi; real.checkFiles = originalFiles; }
}

{
  const { presentation, mergeWorkers } = require('./board');
  const passing = { facts: [], status: [], recorded: [['Claude', { ok: true }], ['Codex', { ok: true }]] };
  assert.match(presentation({}, { finished: true }, null, passing, { on: false }).reason, /turn on the queue/);
  assert.match(presentation({}, { finished: true }, null, passing, { on: true, paused: true }).reason, /resume the queue/);
  assert.match(presentation({}, { finished: true }, null, passing, { on: true, automerge: false }).reason, /enable automatic/);
  const held = presentation({ key: 'repo#1', held: 'manual check' }, { failed: true }, null, null);
  assert.equal(held.reason, 'Held: manual check. Run "queue retry repo#1" on the Mac');
  assert.notEqual(held.action, 'start');
  const result = mergeWorkers([{ name: 'repo', items: [] }], [{ key: 'repo#1', stage: 'done' }], { workers: { 'repo#1': { finished: true } } });
  assert.equal(result[0].items.length, 0);
  const heldResult = mergeWorkers([{ name: 'repo', items: [{ key: 'repo#1', column: 'waiting on the owner', action: 'start', issueUrl: 'https://github.com/owner/repo/issues/1' }] }], [{ key: 'repo#1' }], { workers: { 'repo#1': { failed: true } }, held: { 'repo#1': 'manual check' } });
  assert.equal(heldResult[0].items[0].action, 'issue');
  assert.match(heldResult[0].items[0].reason, /queue retry repo#1/);
}

// Lane decisions for finished, absent and running workers.
{
  const { presentation, mergeWorkers } = require('./board');
  const pass = { facts: [], status: [], recorded: [['Claude', { ok: true }], ['Codex', { ok: true }]] };
  for (const worker of [null, { finished: true }]) {
    for (const problem of ['CI failed', 'missing CI', 'GitHub says it cannot merge', 'changes requested by reviewer', 'recorded review needs changes']) {
      const item = presentation({}, worker, null, { ...pass, status: [problem] }, { scheduled: true });
      assert.deepStrictEqual([item.column, item.reason, item.action], ['waiting on the owner', problem, 'pr']);
    }
    for (const unknown of ['CI could not be read', 'GitHub has not worked out whether it merges']) assert.equal(presentation({}, worker, null, { ...pass, status: [unknown] }).column, 'in review');
    const missing = { ...pass, recorded: [] };
    assert.match(presentation({}, worker, null, missing).reason, /^No queue merge is scheduled: check its reviews, then merge it/);
    assert.equal(presentation({}, worker, null, missing, { scheduled: true }).column, 'in review');
  }
  assert.equal(presentation({}, {}, null, { ...pass, status: ['CI failed'] }).column, 'in review');
  assert.equal(column({ status: 'Paused', why: 'repo paused' }, {}), 'queued');
  assert.equal(presentation({ status: 'Ready' }, { reportedBlocked: true }, null, null).column, undefined);
  const board = [{ name: 'repo', items: [
    { key: 'repo#1', column: 'queued', since: 'old', agent: 'Gemini' },
    { key: 'repo#2', column: 'queued', reapproved: true },
    { key: 'repo#3', column: 'merged', since: 'old' },
    { key: 'repo#4', column: 'included in main' },
  ] }];
  const workers = { 'repo#1': {}, 'repo#2': { reportedBlocked: true, finished: true }, 'repo#3': { failed: true }, 'repo#4': { stopped: true }, 'repo#5': {} };
  const rows = [{ key: 'repo#1', liveStatus: 'working' }, { key: 'repo#2' }, { key: 'repo#3', pr: { number: 1 } }, { key: 'repo#4' }, { key: 'repo#5' }];
  const result = mergeWorkers(board, rows, { on: false, workers })[0].items;
  assert.equal(result.length, 4);
  assert.deepStrictEqual([result[0].column, result[0].since, result[0].agent], ['working', 'old', 'Gemini']);
  assert.equal(result[1].column, 'queued');
  assert.deepStrictEqual(result.slice(2), board[0].items.slice(2));
  const gone = mergeWorkers(board, [{ key: 'repo#1', stage: 'no terminal' }], { on: false, workers })[0].items[0];
  assert.deepStrictEqual([gone.column, gone.reason, gone.action], ['waiting on the owner', 'Its worker is gone and the queue is off', 'start']);
  assert.equal(mergeWorkers(board, [{ key: 'repo#1', stage: 'no terminal', error: 'offline' }], { on: false, workers })[0].items[0].column, 'queued');
  assert.equal(mergeWorkers(board, [{ key: 'repo#1', stage: 'no terminal' }], { on: true, workers })[0].items[0].column, 'queued');
}

// Pending CI is informational; completed failures need the owner.
{
  const { presentation, mergeWorkers } = require('./board');
  const pass = { facts: [], status: [], recorded: [['Claude', { ok: true }], ['Codex', { ok: true }]] };
  for (const status of ['in_progress', 'queued', 'pending', 'waiting', 'requested']) {
    const reason = `CI is not green: build.yml is ${status}`;
    const item = presentation({}, { finished: true }, null, { ...pass, status: [reason] });
    assert.deepStrictEqual([item.column, item.reason], ['in review', reason]);
  }
  const missing = 'CI has no successful run of: build';
  assert.deepStrictEqual([presentation({}, null, null, { ...pass, status: [missing] }).column, presentation({}, null, null, { ...pass, status: [missing] }).reason], ['in review', missing]);
  for (const status of ['failure', 'cancelled', 'timed_out']) assert.equal(presentation({}, null, null, { ...pass, status: [`CI is not green: build.yml is ${status}`] }).column, 'waiting on the owner');
  const item = mergeWorkers([{ name: 'repo', items: [{ key: 'repo#1', column: 'working' }] }], [{ key: 'repo#1', pr: { number: 5 }, liveStatus: 'blocked' }], { workers: { 'repo#1': {} } })[0].items[0];
  assert.equal(item.action, 'pr');
  assert.equal(item.pr.number, 5);
}
