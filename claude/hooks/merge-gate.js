// PreToolUse(Bash): blocks "gh pr merge" unless a Claude and a Gemini review of the PR's current head both end "VERDICT: ok".
// Guards against slips, not tampering: the reviews are comments posted from the same account.
const { execFileSync } = require('child_process');

const MERGE = /(?:^|[;&|\n({]|\$\()[ \t]*(?:\w+=\S*[ \t]+)*(?:rtk[ \t]+(?:bypass[ \t]+)?)?(?:\S*\/)?gh[ \t]+(?:(?:-R|--repo)[ =]\S+[ \t]+)?pr[ \t]+merge\b([^;&|\n]*)/g;
const unquote = s => s.replace(/^['"]|['"]$/g, '');

function merges(command) {
  return [...command.matchAll(MERGE)].map(m => {
    const cd = [...command.slice(0, m.index + 1).matchAll(/\bcd[ \t]+('[^']*'|"[^"]*"|[^\s;&|]+)/g)].pop();
    const repo = m[0].match(/(?:-R|--repo)[ =](\S+)/);
    return { pr: unquote(m[1].trim().split(/\s+/)[0]), auto: /--auto\b/.test(m[1]),
      repo: repo && unquote(repo[1]), dir: cd && unquote(cd[1]) };
  });
}

// Why this head may not be merged, or null. The latest review per reviewer wins.
function problem(comments, head) {
  const bad = ['Claude', 'Gemini'].filter(who => {
    const last = comments.filter(c => c.viewerDidAuthor && c.body.startsWith(`## Automated review (${who}`)).pop();
    const verdicts = last ? last.body.match(/^VERDICT: .*$/gm) : null;
    return !(last && last.body.includes(head.slice(0, 7)) && verdicts && verdicts.pop().trim() === 'VERDICT: ok');
  });
  return bad.length ? `no "VERDICT: ok" review of head ${head.slice(0, 7)} from: ${bad.join(', ')}` : null;
}

function check(command, cwd) {
  if (/\bgh\b[^\n]*\bapi\b[^\n]*(pulls\/\d+\/merge\b[^\n]*(-X|--method)[ =]?PUT|(-X|--method)[ =]?PUT[^\n]*pulls\/\d+\/merge\b|mergePullRequest)/.test(command))
    return 'merge with "gh pr merge <number>", not the API';
  for (const { pr, auto, repo, dir } of merges(command)) {
    if (!/^(\d+|https:\/\/\S+\/pull\/\d+)$/.test(pr)) return 'write it as "gh pr merge <number> ..." so the reviews can be checked';
    if (auto) return '--auto can merge a commit nobody reviewed';
    const args = ['pr', 'view', pr, '--json', 'headRefOid,comments', ...(repo ? ['-R', repo] : [])];
    const view = JSON.parse(execFileSync('gh', args, { cwd: require('path').resolve(cwd, dir || '.'), encoding: 'utf8' }));
    const why = problem(view.comments, view.headRefOid);
    if (why) return `PR ${pr}: ${why}`;
  }
  return null;
}

module.exports = { merges, problem, check };

if (require.main === module) {
  let why;
  try {
    const { tool_input, cwd } = JSON.parse(require('fs').readFileSync(0, 'utf8'));
    why = check(tool_input.command, cwd);
  } catch (e) {
    why = `could not check the reviews (${e.message.split('\n')[0]})`;
  }
  if (why) {
    console.error(`Merge blocked: ${why}. Get both reviews posted (ship-issue step 6). The owner's OK does not replace them; to skip them the owner merges it themselves.`);
    process.exit(2);
  }
}
