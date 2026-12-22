// node merge-gate.test.js
const assert = require('assert');
const { merges, problem, check } = require('./merge-gate');

const head = 'abc1234ffff';
const rev = (who, sha, verdict, mine = true) =>
  ({ viewerDidAuthor: mine, body: `## Automated review (${who})\n\nCommit ${sha}\n\nVERDICT: ${verdict}\n\nfooter` });
const c = rev('Claude sonnet', 'abc1234', 'ok'), g = rev('Gemini', 'abc1234', 'ok');

assert.strictEqual(problem([c, g], head), null);
assert.match(problem([c], head), /Gemini/);                                        // one review only
assert.match(problem([c, rev('Gemini', '999999f', 'ok')], head), /Gemini/);        // reviewed an older commit
assert.match(problem([c, g, rev('Gemini', 'abc1234', 'changes needed')], head), /Gemini/); // latest wins
assert.match(problem([c, rev('Gemini', 'abc1234', 'ok', false)], head), /Gemini/); // someone else's comment

assert.deepStrictEqual(merges("cd '/a b' && gh pr merge 332 --merge").map(m => [m.pr, m.dir]), [['332', '/a b']]);
assert.strictEqual(merges('gh pr merge 1; rtk gh -R o/r pr merge 2').length, 2);
assert.strictEqual(merges('grep "gh pr merge" SKILL.md').length, 0);
assert.match(check('gh pr merge --merge', '.'), /number/);
assert.match(check('gh pr merge 5 --auto', '.'), /auto/);
assert.match(check('gh api -X PUT repos/o/r/pulls/5/merge', '.'), /API/);
assert.strictEqual(check('gh pr view 5', '.'), null);
console.log('ok');
