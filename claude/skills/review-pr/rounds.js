const { execFileSync } = require('child_process');

const { BOT } = require('./review');

const causes = ['unclear done-when', 'weak first draft', 'design', 'moved requirements', 'reviewer noise'];

function roundCount(comments) {
  const commits = new Set();
  for (const comment of comments || []) {
    // "gh --json" names the workers' bot without saying it is one; this only counts rounds.
    if ((comment.viewerDidAuthor === true || comment.author?.login === BOT) && comment.body?.startsWith('## Automated review (')) {
      const sha = comment.body.match(/\b[0-9a-f]{40}\b/i);
      if (sha) commits.add(sha[0].toLowerCase());
    }
  }
  return commits.size;
}

function cause(body) {
  const visible = (body || '').replace(/<!--[\s\S]*?(?:-->|$)/g, text => text.replace(/[^\r\n]/g, ' '));
  for (const line of visible.split(/\r?\n/)) {
    const match = line.match(/^Rounds cause: (unclear done-when|weak first draft|design|moved requirements|reviewer noise)$/i);
    if (match) return match[1].toLowerCase();
  }
  return 'cause not recorded';
}

function report(repo, prs) {
  const reviewed = prs.map(pr => ({ number: pr.number, rounds: roundCount(pr.comments), cause: cause(pr.body) }))
    .filter(pr => pr.rounds > 0);
  if (!reviewed.length) return `${repo}: 0 reviewed`;
  const over = reviewed.filter(pr => pr.rounds > 2).sort((a, b) => b.rounds - a.rounds);
  const count = n => reviewed.filter(pr => pr.rounds === n).length;
  const lines = [`${repo}: ${reviewed.length} reviewed, 1 round: ${count(1)}, 2: ${count(2)}, 3 or more: ${over.length} (${Math.round(over.length * 100 / reviewed.length)}% over 2)`];
  for (const pr of over) lines.push(`#${pr.number} ${pr.rounds} rounds: ${pr.cause}`);
  for (const name of [...causes, 'cause not recorded']) lines.push(`${name}: ${over.filter(pr => pr.cause === name).length}`);
  return lines.join('\n');
}

function validArgs(args) {
  return args.length >= 1 && args.length <= 2 && /^[\w.-]+\/[\w.-]+$/.test(args[0]) &&
    (args.length === 1 || (/^\d+$/.test(args[1]) && Number.isSafeInteger(Number(args[1])) && Number(args[1]) > 0));
}

function main(args) {
  if (!validArgs(args)) {
    console.error('Usage: node rounds.js <owner/repo> [limit=40]');
    process.exitCode = 2;
    return;
  }
  const [repo, limit = '40'] = args;
  const json = execFileSync('gh', ['pr', 'list', '-R', repo, '--state', 'all', '--limit', String(limit), '--json', 'number,body,comments'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  console.log(report(repo, JSON.parse(json)));
}

module.exports = { roundCount, cause, report, validArgs };
if (require.main === module) main(process.argv.slice(2));
