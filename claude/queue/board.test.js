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
  [ready, { released: true }, 'released'],
  [{ status: 'Blocked', why: 'blocked by r#2' }, {}, 'queued'],
  [{ status: 'Held', why: 'held' }, {}, 'waiting on the owner'],
  [{ status: 'Not approved' }, { working: true }, 'working'],
  [ready, { working: true, waiting: true }, 'waiting on the owner'],
  [ready, { working: true, waiting: true, merged: true }, 'merged'],
  [ready, { working: true, waiting: true, merged: true, released: true }, 'released'],
]) assert.strictEqual(column(issue, facts), expected);
console.log('board classification passed');

const { releaseState } = require('./board');
const pr = (oid, baseRefName = 'develop') => ({ state: 'MERGED', baseRefName, mergeCommit: oid && { oid } });
assert.deepStrictEqual(releaseState([], new Set()), { merged: true, reason: 'closed without a PR' });
assert.deepStrictEqual(releaseState([pr('a')], null), { merged: true, reason: 'release state unknown' });
assert.deepStrictEqual(releaseState([pr(null)], new Set()), { merged: true, reason: 'release state unknown' });
assert.deepStrictEqual(releaseState([pr('a')], new Set(['a'])), { merged: true });
assert.deepStrictEqual(releaseState([pr('a'), pr('b')], new Set(['b'])), { merged: true });
assert.deepStrictEqual(releaseState([pr('a')], new Set()), { released: true });
// Merged into another PR's branch: not proof that it reached develop.
assert.deepStrictEqual(releaseState([pr('a', 'other-branch')], new Set()), { merged: true, reason: 'release state unknown' });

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
  assert.strictEqual(good.items[0].reason, 'release state unknown');
  assert.strictEqual(good.partial, true); // read again sooner
}
assert.strictEqual(boardFixture('complete')[1].partial, false);
assert.strictEqual(boardFixture('complete')[1].items[0].column, 'released');
assert.strictEqual(boardFixture('mismatch')[1].ahead, 2);
assert.strictEqual(boardFixture('foreign')[1].items[0].reason, 'release state unknown');
assert.strictEqual(boardFixture('ahead')[1].partial, false);
assert.strictEqual(boardFixture('ahead')[1].items[0].column, 'merged');
assert.strictEqual(boardFixture('ahead')[1].items[0].reason, '');
assert.match(boardFixture('graphql-error')[1].error, /could not read closing PRs/);
assert.match(boardFixture('next-page')[1].error, /could not read all closing PRs/);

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
