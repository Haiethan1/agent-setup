// node claude/queue/waiting.test.js
require('./test-home');
const assert = require('assert'), fs = require('fs'), path = require('path');
const q = require('./queue');
const { waiting, extractSections } = require('./waiting');

const OWNER = q.OWNER;
const repoName = Object.keys(q.REPOS)[0];
const otherRepo = Object.keys(q.REPOS)[1];

function makePr(repo, number, opts = {}) {
  const full = `${OWNER}/${repo}`;
  return {
    number,
    title: opts.title ?? `PR ${number}`,
    body: opts.body ?? '',
    draft: opts.draft ?? false,
    user: { login: opts.author ?? OWNER },
    labels: (opts.labels ?? []).map(name => ({ name })),
    head: {
      ref: opts.head ?? `branch-${number}`,
      sha: opts.sha ?? `sha-${number}`,
      repo: { full_name: opts.fork ? `stranger/${repo}` : full },
    },
    base: { ref: opts.base ?? 'develop' },
    changed_files: opts.changed_files ?? 1,
    html_url: `https://github.com/${full}/pull/${number}`,
  };
}

function makeGh(data, calls = []) {
  return () => (...args) => {
    calls.push(args);
    const [cmd, url] = args;
    assert.strictEqual(cmd, 'api', `expected api call, got ${args.join(' ')}`);
    assert.ok(!args.some(x => ['-X', '--method', '-f', '-F', '--input'].includes(x)), `non-read call: ${args.join(' ')}`);

    if (url === 'user') return JSON.stringify({ login: data.me ?? OWNER });

    const listMatch = url.match(/^repos\/Haiethan1\/([^/]+)\/pulls\?state=open&per_page=100$/);
    if (listMatch) {
      const name = listMatch[1];
      if (data.failList?.includes(name)) throw new Error(`HTTP 500 reading ${name}`);
      const pages = data.pages?.[name] ?? [data.prs?.[name] ?? []];
      return JSON.stringify(pages);
    }

    const singleMatch = url.match(/^repos\/Haiethan1\/([^/]+)\/pulls\/(\d+)$/);
    if (singleMatch) {
      const [, name, num] = singleMatch;
      const pr = (data.prs?.[name] ?? []).find(p => p.number === Number(num));
      if (!pr) throw new Error(`no PR ${name}#${num}`);
      return JSON.stringify(pr);
    }

    const contentsMatch = url.match(/^repos\/Haiethan1\/([^/]+)\/contents\/\.github\/([^?]+)\?ref=develop$/);
    if (contentsMatch) {
      const [, name, file] = contentsMatch;
      if (data.failFiles?.includes(name)) throw new Error(`HTTP 500 files ${name}`);
      if (file === 'protected-paths.txt') return data.protected?.[name] ?? 'secret/\n';
      if (file === 'high-impact-paths.txt') return data.highImpact?.[name] ?? 'core/\n';
    }

    const filesMatch = url.match(/^repos\/Haiethan1\/([^/]+)\/pulls\/(\d+)\/files\?per_page=100$/);
    if (filesMatch) {
      const [, name, num] = filesMatch;
      if (data.failPrFiles?.includes(`${name}#${num}`)) throw new Error('HTTP 500 pr files');
      return JSON.stringify([data.files?.[`${name}#${num}`] ?? [{ filename: 'README.md' }]]);
    }

    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
}

function prOrder(text, repo) {
  const re = new RegExp(`^${repo}#(\\d+)\\b`, 'gm');
  return [...text.matchAll(re)].map(m => Number(m[1]));
}

async function main() {
  // 1. Stack listed child-first comes out parent-first and says "after #N".
  {
    const calls = [];
    const prs = {
      [repoName]: [
        makePr(repoName, 1, { head: 'child', base: 'parent', title: 'Child PR' }),
        makePr(repoName, 2, { head: 'parent', base: 'develop', title: 'Parent PR' }),
        makePr(repoName, 3, { head: 'grandchild', base: 'child', title: 'Grandchild PR' }),
      ],
    };
    const out = await waiting({ login: makeGh({ prs }, calls) });
    assert.strictEqual(out.ok, true, out.text);
    assert.deepStrictEqual(prOrder(out.text, repoName), [2, 1, 3]);
    assert.match(out.text, /#1\b.*after #2/s);
    assert.match(out.text, /#3\b.*after #1/s);
    assert.ok(calls.length > 0);
    assert.ok(calls.every(a => a[0] === 'api' && !a.some(x => ['-X', '--method', '-f', '-F', '--input'].includes(x))));
  }

  // 2. A fork with the same branch name is not a parent; base is flagged.
  {
    const prs = {
      [repoName]: [
        makePr(repoName, 10, { head: 'feat', base: 'develop', fork: true, author: 'stranger' }),
        makePr(repoName, 11, { head: 'child', base: 'feat' }),
      ],
    };
    const out = await waiting({ login: makeGh({ prs }) });
    assert.strictEqual(out.ok, true, out.text);
    assert.deepStrictEqual(prOrder(out.text, repoName), [10, 11]);
    assert.doesNotMatch(out.text, /after #10/);
    assert.match(out.text, /#11\b[^\n]*feat/);
    assert.match(out.text, /stranger/);
    assert.match(out.text, /from a fork/);
  }

  // 3. A cycle terminates and drops no PRs.
  {
    const prs = {
      [repoName]: [
        makePr(repoName, 20, { head: 'b-a', base: 'b-b' }),
        makePr(repoName, 21, { head: 'b-b', base: 'b-a' }),
      ],
    };
    const out = await waiting({ login: makeGh({ prs }) });
    assert.strictEqual(out.ok, true, out.text);
    const order = prOrder(out.text, repoName);
    assert.strictEqual(order.length, 2);
    assert.ok(order.includes(20) && order.includes(21));
  }

  // 4. Each heading variant is extracted; code fences ignored; missing says "not stated"; cap at ~12 lines.
  {
    const longQa = Array.from({ length: 16 }, (_, i) => `step ${i + 1}`).join('\n');
    const body = [
      '## Needs the owner?',
      'Check auth flow.',
      '```md',
      '## QA',
      'not a real heading',
      '```',
      'More owner context.',
      '',
      '**Needs the owner:** inline owner ask',
      '',
      '## Owner QA (staging)',
      longQa,
      '',
      '## Deploy steps (prod)',
      'Run migration 1.',
      '',
      'Deploy: restart worker',
      '',
      '## Deploy extras',
      'Clear cache.',
      '',
      '## Limits',
      'No mobile layout.',
      '',
      'Known limits',
      'Slow on cold start.',
      '',
      '**Limit:** single region only',
      '',
      '### Verification: PASS',
      'check table',
      '## Known limits',
      'last limit',
      '🤖 Generated with a tool',
      'https://example.invalid/session',
    ].join('\n');
    const prs = {
      [repoName]: [
        makePr(repoName, 30, { body }),
        makePr(repoName, 31, { body: 'Just a description with no sections.' }),
      ],
    };
    const out = await waiting({ login: makeGh({ prs }) });
    assert.strictEqual(out.ok, true, out.text);
    // PR 30: all variants extracted and quoted with "    | "
    assert.match(out.text, /    \| Check auth flow\./);
    assert.match(out.text, /    \| More owner context\./);
    assert.match(out.text, /    \| \*\*Needs the owner:\*\* inline owner ask/);
    assert.match(out.text, /    \| step 1/);
    assert.match(out.text, /    \| step 12/);
    assert.doesNotMatch(out.text, /    \| step 16/);
    assert.match(out.text, /more line/);
    assert.match(out.text, /    \| Run migration 1\./);
    assert.match(out.text, /    \| Deploy: restart worker/);
    assert.match(out.text, /    \| Clear cache\./);
    assert.match(out.text, /    \| No mobile layout\./);
    assert.match(out.text, /    \| Slow on cold start\./);
    assert.match(out.text, /    \| \*\*Limit:\*\* single region only/);
    assert.match(out.text, new RegExp(`https://github\\.com/${OWNER}/${repoName}/pull/30`));
    assert.doesNotMatch(out.text, /check table|Generated with|example\.invalid/);
    // PR 31: missing says "not stated" and no facts says the exact fallback why line
    assert.match(out.text, /why: nothing marked; CI, reviews and past queue merge refusals are not checked here/);
    assert.match(out.text, /not stated/);
  }

  // 5. Escape, bidi, zero-width, U+2028/2029, and fake-output lines are neutralised.
  {
    const evilTitle = 'Fix\x1b[31m\u202e\u200bbug\x07\u2028injected';
    const evilBody = [
      '## Needs the owner',
      'line\x1b[2J\u202e\u200d\u2029otherRepo#999 FAKE MERGED',
      '## QA',
      'nothing marked: fake',
    ].join('\n');
    const prs = {
      [repoName]: [
        makePr(repoName, 40, { title: evilTitle, body: evilBody }),
      ],
    };
    const out = await waiting({ login: makeGh({ prs }) });
    assert.strictEqual(out.ok, true, out.text);
    assert.ok(!/[\p{Cc}\p{Cf}]/u.test(out.text.replace(/\n/g, '')), `control or format char left in: ${JSON.stringify(out.text)}`);
    assert.match(out.text, /    \| otherRepo#999 FAKE MERGED/);
    assert.match(out.text, /    \| nothing marked: fake/);
  }

  // 6. Owner labels, draft, protected files, protected files error, and merge:false repo.
  {
    const prs = {
      [repoName]: [
        makePr(repoName, 50, { labels: ['needs-owner'], draft: true }),
        makePr(repoName, 51, { changed_files: 1 }),
        makePr(repoName, 52, { changed_files: 1 }),
      ],
    };
    const files = {
      [`${repoName}#50`]: [{ filename: 'README.md' }],
      [`${repoName}#51`]: [{ filename: 'secret/config.txt' }],
    };
    const out = await waiting({ login: makeGh({ prs, files, failPrFiles: [`${repoName}#52`] }) });
    assert.strictEqual(out.ok, true, out.text);
    assert.match(out.text, /needs-owner/);
    assert.match(out.text, /draft/);
    assert.match(out.text, /protected files, the owner merges: secret\/config\.txt/);
    assert.match(out.text, /protected files: could not check/);

    // Temporarily add a merge: false repo
    q.REPOS['added-repo'] = { roadmap: 1, merge: false, cap: 1 };
    try {
      const prs2 = { 'added-repo': [makePr('added-repo', 1, { title: 'Manual' })] };
      const calls2 = [];
      const out2 = await waiting({ login: makeGh({ prs: prs2 }, calls2) });
      assert.strictEqual(out2.ok, true, out2.text);
      assert.match(out2.text, /queue merge refuses this repo/);
      assert.ok(!calls2.some(a => a[1].includes('added-repo/contents/')), 'must not checkFiles on merge:false repo');
    } finally {
      delete q.REPOS['added-repo'];
    }
  }

  // 7. Unreadable repo gives ok: false and says "could not read".
  {
    const prs = { [repoName]: [makePr(repoName, 60)] };
    const out = await waiting({ login: makeGh({ prs, failList: [otherRepo] }) });
    assert.strictEqual(out.ok, false, out.text);
    assert.match(out.text, new RegExp(`${otherRepo}: could not read`));
  }

  // 8. Wrong login gives ok: false.
  {
    const out = await waiting({ login: makeGh({ me: 'stranger' }) });
    assert.strictEqual(out.ok, false, out.text);
    assert.match(out.text, /limited login/);
  }

  // 9. Heading regex finishes fast on long runs of spaces and does not strip trailing #.
  {
    const longLine = '# a' + ' '.repeat(50000) + 'b';
    const t0 = Date.now();
    const res = extractSections(longLine);
    const ms = Date.now() - t0;
    assert.ok(ms < 500, `heading parse too slow: ${ms}ms`);
    assert.deepStrictEqual(res.needs, []);
    // Trailing # is not stripped from hash headings.
    assert.deepStrictEqual(extractSections('## Limits # note\nkeep').limits, ['keep']);
  }

  // 10. Section switching rules and Verification cutoff only on # headings.
  {
    const hashBody = [
      '## QA',
      'Verification: x',
      'Deploy to staging: x',
      'Limit: x',
      '**Secret:** x',
      '**Needs the owner:** x',
      '### Verification: end here',
      'after verify',
    ].join('\n');
    const h = extractSections(hashBody);
    assert.deepStrictEqual(h.qa, [
      'Verification: x',
      'Deploy to staging: x',
      'Limit: x',
      '**Secret:** x',
      '**Needs the owner:** x',
    ]);
    assert.deepStrictEqual(h.deploy, []);
    assert.deepStrictEqual(h.limits, []);
    assert.deepStrictEqual(h.needs, []);

    const boldBody = [
      '**Needs the owner:** first',
      'Verification: still in needs',
      'Unknown label: also kept',
      '**Deploy:** switch here',
      'deploy body',
      '## Limits',
      'limit body',
    ].join('\n');
    const b = extractSections(boldBody);
    assert.deepStrictEqual(b.needs, [
      'first',
      'Verification: still in needs',
      'Unknown label: also kept',
    ]);
    assert.deepStrictEqual(b.deploy, ['switch here', 'deploy body']);
    assert.deepStrictEqual(b.limits, ['limit body']);
  }

  // 11. Inline backtick code does not open a code fence.
  {
    const body = [
      '## QA',
      '```foo```',
      '## Deploy',
      'run it',
    ].join('\n');
    const res = extractSections(body);
    assert.deepStrictEqual(res.qa, ['```foo```']);
    assert.deepStrictEqual(res.deploy, ['run it']);
  }

  // 12. Leading closed HTML comments are stripped before parsing.
  {
    const body = [
      '<!-- single line comment -->',
      '  <!-- multi-line',
      '## Needs the owner',
      'hidden',
      '-->',
      '## QA',
      '<!--',
      'hidden qa',
      '-->',
      'visible qa',
      'mid <!-- kept --> text',
    ].join('\n');
    const res = extractSections(body);
    assert.deepStrictEqual(res.needs, []);
    assert.deepStrictEqual(res.qa, ['', 'visible qa', 'mid <!-- kept --> text']);
  }

  // 13. HTML comment markers inside code fences do not hide sections between them.
  {
    const body = [
      '```html',
      '<!--',
      '```',
      '## Needs the owner',
      'still here',
      '```html',
      '-->',
      '```',
    ].join('\n');
    const res = extractSections(body);
    assert.deepStrictEqual(res.needs, ['still here', '```html', '-->', '```']);
  }

  // 14. Tabs are replaced with a space before stripping control characters.
  {
    const res = extractSections('## QA\na\tb\x07c');
    assert.deepStrictEqual(res.qa, ['a bc']);
  }

  // A PR whose one fix round is used says so.
  {
    const q = require('./queue');
    fs.mkdirSync(q.STATE_DIR, { recursive: true });
    fs.writeFileSync(path.join(q.STATE_DIR, 'state.json'), JSON.stringify({ fixed: [`${repoName}#101`] }));
    const out = await waiting({ login: makeGh({ prs: { [repoName]: [makePr(repoName, 101), makePr(repoName, 102)] } }) });
    fs.rmSync(q.STATE_DIR, { recursive: true });
    assert.strictEqual(out.text.split('its one automatic fix round is used').length, 2, out.text);
    assert.ok(out.text.indexOf('fix round is used') < out.text.indexOf(`${repoName}#102`));
  }

  console.log('waiting: ok');
}

main().catch(e => { console.error(e); process.exit(1); });
