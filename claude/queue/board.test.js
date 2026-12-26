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
    api: () => ({ data: { repository: { i1: { closedByPullRequestsReferences: { pageInfo: { hasNextPage: false }, nodes: [pr('a')] } } } } }),
    pages: () => [[]],
  };
  const login = () => (...args) => {
    if (args[0] === 'pr') return '[]';
    if (mode === 'failure') throw Error('compare offline');
    return JSON.stringify([{ ahead_by: mode === 'mismatch' ? 2 : 0, commits: [] }]);
  };
  return readBoard({}, { q, login, waiting: {} });
}
for (const mode of ['failure', 'mismatch']) {
  const [bad, good] = boardFixture(mode);
  assert.match(bad.error, /offline/);
  assert.strictEqual(good.lastRelease, null);
  assert.strictEqual(good.items[0].column, 'merged');
  assert.strictEqual(good.items[0].reason, 'release state unknown');
}
assert.strictEqual(boardFixture('complete')[1].items[0].column, 'released');
