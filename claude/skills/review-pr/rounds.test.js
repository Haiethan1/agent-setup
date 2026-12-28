require('../../queue/test-home');
const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { roundCount, cause, report, validArgs } = require('./rounds');

const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40), d = 'd'.repeat(40);
const review = body => ({ viewerDidAuthor: true, body: `## Automated review (model)\n${body}` });
assert.strictEqual(roundCount([
  review(`Commit \`${a}\``), review(`Commit ${a.toUpperCase()}, reviewed by the queue before merging.`),
  review(`Reviewed o/r#1 at commit ${b}.`), review(`Reviewed commit \`${c}\`.`),
  review('No commit'), review(`sha256 ${'e'.repeat(64)}`), { viewerDidAuthor: false, body: `## Automated review (model) ${d}` },
  { viewerDidAuthor: true, body: `other ${d}` },
]), 3);
assert.strictEqual(roundCount([{ viewerDidAuthor: false, author: { login: 'sw-factory-worker' }, body: review(a).body }]), 1);
assert.strictEqual(roundCount([]), 0);
for (const value of ['unclear done-when', 'weak first draft', 'design', 'moved requirements', 'reviewer noise']) {
  assert.strictEqual(cause(`Intro\r\nROUNDS CAUSE: ${value.toUpperCase()}\r\n`), value);
}
assert.strictEqual(cause('<!--\nRounds cause: design\n-->\nRounds cause: reviewer noise'), 'reviewer noise');
assert.strictEqual(cause('<!-- Rounds cause: design -->\nRounds cause: design extra'), 'cause not recorded');
assert.strictEqual(cause('<!--\nRounds cause: design'), 'cause not recorded');
assert.strictEqual(cause(' Rounds cause: design\nRounds cause: design '), 'cause not recorded');
assert.strictEqual(report('o/r', []), 'o/r: 0 reviewed');
const prs = [
  { number: 1, comments: [review(a)], body: '' },
  { number: 2, comments: [review(a), review(b)], body: '' },
  { number: 3, comments: [review(a), review(b), review(c)], body: 'Rounds cause: DESIGN' },
  { number: 4, comments: [review(a), review(b), review(c), review(d)], body: '' },
  { number: 5, comments: [], body: 'Rounds cause: design' },
];
assert.strictEqual(report('o/r', prs), [
  'o/r: 4 reviewed, 1 round: 1, 2: 1, 3 or more: 2 (50% over 2)',
  '#4 4 rounds: cause not recorded', '#3 3 rounds: design',
  'unclear done-when: 0', 'weak first draft: 0', 'design: 1',
  'moved requirements: 0', 'reviewer noise: 0', 'cause not recorded: 1',
].join('\n'));
assert.ok(validArgs(['org-name/repo.name', '40']));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rounds-test-'));
try {
  for (const args of [[], ['bad'], ['a/b/c'], ['a/b', '0'], ['a/b', '-1'], ['a/b', '1.5'], ['a/b', ''], ['a/b', '1', 'extra']]) {
    assert.strictEqual(validArgs(args), false);
    const result = spawnSync(process.execPath, [path.join(__dirname, 'rounds.js'), ...args], {
      encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, PATH: home },
    });
    assert.strictEqual(result.status, 2);
    assert.match(result.stderr, /^Usage: node rounds\.js/);
  }
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
console.log('ok');
