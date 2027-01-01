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
    mergeable: true,
    html_url: `https://github.com/${full}/pull/${number}`,
  };
}

function makeGh(data, calls = []) {
  return () => (...args) => {
    calls.push(args);
    const [cmd, url] = args;
    assert.strictEqual(cmd, 'api', `expected api call, got ${args.join(' ')}`);
    assert.ok(url === 'graphql' || !args.some(x => ['-X', '--method', '-f', '-F', '--input'].includes(x)), `non-read call: ${args.join(' ')}`);

    if (url === 'graphql') {
      if (data.failGraph) throw new Error('HTTP 502 checks');
      const query = args[3];
      const name = query.match(/name:\s*"([^"]+)"/)[1];
      const nodes = {};
      for (const [, number] of query.matchAll(/p(\d+):\s*pullRequest\(number:\s*\d+\)/g)) {
        const pr = (data.prs?.[name] ?? []).find(p => p.number === Number(number));
        nodes[`p${number}`] = { headRefOid: data.graphHeads?.[number] ?? pr.head.sha, ...data.graph?.[number] };
      }
      return JSON.stringify({ data: { repository: nodes } });
    }
    if (url === 'user') return JSON.stringify({ login: data.me ?? OWNER });

    // CI: one green run with every expected job, unless the data says otherwise. Its id is the PR's number.
    const [, ciRepo, ci] = url.match(/^repos\/Haiethan1\/([^/]+)\/((?:commits|actions|activity|issues).*)$/) ?? [];
    if (ci) {
      const { jobs } = q.REPOS[ciRepo], open = data.prs[ciRepo];
      if (/^commits\/\w+\/pulls/.test(ci)) return JSON.stringify([open.filter(p => ci.includes(p.head.sha))]);
      if (/^issues\/\d+\/events/.test(ci)) return JSON.stringify([data.events?.[ci.split('/')[1]] ?? []]);
      if (ci.startsWith('activity') && data.failActivity) throw new Error('activity unavailable');
      if (ci.startsWith('activity')) return JSON.stringify(open.filter(p => ci.includes(`${encodeURIComponent(`refs/heads/${p.head.ref}`)}&`))
        .map(p => ({ activity_type: 'branch_creation', after: p.head.sha, actor: { login: data.pushers?.[p.number] ?? OWNER } })));
      if (ci.startsWith('actions/runs?')) {
        const { number } = open.find(p => ci.includes(p.head.sha));
        if (data.failRuns === number) throw new Error('HTTP 502 runs');
        return JSON.stringify([{ workflow_runs: data.runs?.[number] ?? [{ id: number, path: 'ci.yml', run_number: 1, status: 'completed', conclusion: 'success', created_at: '2026-01-01' }] }]);
      }
      const id = Number(ci.split('/')[2]);
      if (ci.startsWith('actions/runs/')) return JSON.stringify([{ jobs: (data.jobs?.[id] ?? jobs).map(name => ({ name, id: id * 100 + jobs.indexOf(name), conclusion: 'success' })) }]);
      const replay = jobs[id % 100] === 'replay', python = q.REPOS[ciRepo].results;
      if (data.failLog === (replay ? 'replay' : 'test-guard')) throw new Error('log unavailable');
      if (data.logs?.[replay ? 'replay' : 'test-guard'] !== undefined) return data.logs[replay ? 'replay' : 'test-guard'];
      return [`##[group]Run ${python ? 'python' : 'pnpm guard'} --base "origin/develop"`, replay ? 'IDENTICAL: same' : data.guard?.[Math.floor(id / 100)]
        ?? (python ? 'No removed assertions, new [Ignore]s, deleted tests or re-approved snapshots.' : 'No test-weakening findings (origin/develop...HEAD).')].join('\n');
    }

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
    assert.match(out.text, /why: nothing marked; past queue merge refusals are not checked here/);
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
    assert.strictEqual(out.ok, false, out.text);
    assert.match(out.text, new RegExp(`Incomplete: could not read ${repoName}`));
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
    assert.strictEqual(out.text.split('already sent back once').length, 2, out.text);
    assert.ok(out.text.indexOf('already sent back once') < out.text.indexOf(`${repoName}#102`));
  }

  // Merge list uses only verified heads and never puts titles into the command.
  const green = { id: 1, path: 'ci.yml', run_number: 1, status: 'completed', conclusion: 'success', created_at: '2026-01-01' };
  {
    const sha = n => n.toString(16).padStart(40, '0');
    const prs = { [repoName]: [
      makePr(repoName, 101, { sha: sha(101), title: 'Fix $(touch nope)' }),
      makePr(repoName, 102, { sha: sha(102) }),
      makePr(repoName, 103, { sha: sha(103) }),
      makePr(repoName, 104, { sha: sha(104) }),
      makePr(repoName, 105, { sha: sha(105), draft: true }),
      makePr(repoName, 106, { sha: sha(106), base: 'branch-101' }),
      makePr(repoName, 107, { sha: sha(107), fork: true }),
      makePr(repoName, 108, { sha: sha(108) }),
      makePr(repoName, 109, { sha: sha(109), base: 'main' }),
      makePr(repoName, 110, { sha: 'bad' }),
      makePr(repoName, 111, { sha: sha(111) }),
      makePr(repoName, 112, { sha: sha(112) }),
      makePr(repoName, 113, { sha: sha(113) }),
      makePr(repoName, 114, { sha: sha(114) }),
      makePr(repoName, 115, { sha: sha(115), author: 'stranger' }),
      makePr(repoName, 116, { sha: sha(116) }),
    ].map(p => ({ ...p, mergeable: [114, 116].includes(p.number) ? null : p.number !== 104 })) };
    const calls = [];
    const out = await waiting({ login: makeGh({ prs, runs: { 102: [{ ...green, conclusion: 'failure' }], 103: [{ ...green, status: 'in_progress', conclusion: null }], 113: [] }, graphHeads: { 111: sha(1) } }, calls),
      wait: async () => { prs[repoName].find(p => p.number === 116).mergeable = true; }, // GitHub knows it the second time
      readRecord: file => file.includes(sha(108)) ? { Claude: { pr: 108, ok: false, text: 'VERDICT: changes needed' } } : {} });
    const list = out.text.split('Merge list (in this order):')[1];
    assert.ok(list, out.text);
    assert.ok(list.includes(`${repoName}#101  Fix $(touch nope)`));
    assert.match(list, new RegExp(`${repoName}#112`));
    assert.match(list, new RegExp(`${repoName}#116`));
    assert.ok(list.indexOf(`${repoName}#101`) < list.indexOf(`${repoName}#112`));
    for (const n of [102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 113, 114, 115]) assert.doesNotMatch(list, new RegExp(`${repoName}#${n}\\b`));
    assert.match(out.text, /after #101, then change its base to develop/);
    assert.match(out.text, /GitHub has not worked out whether it merges/);
    assert.match(list, /no recorded review of this head: read the PR's review comments first/);
    const command = list.slice(list.indexOf('gh pr merge 101'));
    assert.ok(!command.includes('$(touch nope)'));
    assert.match(command, new RegExp(`gh pr merge 101 -R ${OWNER}/${repoName} --merge --match-head-commit ${sha(101)}`));
    assert.match(command, / && \\\n/);
    assert.ok(calls.filter(a => /\/pulls\/101$/.test(a[1])).length === 1);
  }

  // Green is not enough: old checks after a change of base, a person's objection and a hold label keep a PR out.
  {
    const party = 'party-games', sha = n => n.toString(16).padStart(40, '0');
    const moved = [{ event: 'base_ref_changed', created_at: '2026-01-02' }];
    const data = {
      prs: {
        ValorantApp: [201, 202, 203, 204, 205, 206, 207, 208, 209].map(n => makePr('ValorantApp', n, { sha: sha(n), labels: n === 204 ? ['blocked'] : n === 206 ? ['needs-owner'] : [], body: n === 205 ? '## Needs the owner\nmigrate first' : '' })),
        [party]: [makePr(party, 301, { sha: sha(301) })],
      },
      events: { 201: moved, 202: moved },
      runs: { 202: [{ ...green, id: 202, run_number: 2, created_at: '2026-01-03' }, { ...green, id: 202, conclusion: 'cancelled' }] }, // a newer run replaced a cancelled one
      jobs: { 207: ['linked-issue'] }, pushers: { 208: 'friend' }, guard: { 209: '2 finding(s)' },
      graph: { 203: { latestOpinionatedReviews: { nodes: [{ state: 'CHANGES_REQUESTED', author: { login: 'friend' } }] } } },
    };
    const ok = { Claude: { pr: 205, ok: true, text: 'VERDICT: ok' }, Gemini: { pr: 205, ok: true, text: 7 } };
    const readRecord = file => file.includes(sha(205)) ? ok : {};
    const out = await waiting({ login: makeGh(data), readRecord });
    const list = out.text.split('Merge list (in this order):')[1];
    for (const n of [201, 203, 204, 207, 208]) assert.doesNotMatch(list, new RegExp(`#${n}\\b`));
    for (const n of [202, 205, 206, 209]) assert.match(list, new RegExp(`gh pr merge ${n} `));
    assert.match(out.text, /ran before the base branch changed/);
    assert.match(out.text, /CI has no successful run of: build-and-test/);
    assert.match(out.text, /cannot show that only Haiethan1 or the workers' bot pushed to it/);
    assert.match(list, /#209 .*the test-weakening guard has findings/);
    assert.match(out.text, /changes requested by friend/);
    assert.match(out.text, /readiness: labelled blocked/);
    assert.match(list, /#205 .* — read its "Needs the owner" above first\n/);
    assert.match(list, /#206 .* — labelled needs-owner/);
    assert.doesNotMatch(list, /gh pr merge 301/);
    assert.match(list, new RegExp(`party-games/pull/301 at ${sha(301).slice(0, 7)}`));
    const down = await waiting({ login: makeGh({ ...data, failGraph: true }), readRecord });
    assert.strictEqual(down.ok, false);
    assert.match(down.text, /Incomplete: could not read ValorantApp, party-games\.\nNothing is ready/);
    // Only non-Claude runners append an objection to owner-merge reviews.
    for (const [text, listed] of [['MERGE: owner\nVERDICT: ok\n\nVERDICT: changes needed', true], ['MERGE: owner\nVERDICT: ok\nVERDICT: changes needed', true], ['MERGE: owner\nVERDICT: changes needed\nVERDICT: changes needed', false],
      ['VERDICT: ok\nVERDICT: changes needed', false], ['MERGE: owner', false], ['MERGE: owner\nVERDICT: changes needed', false], ['VERDICT: changes needed\nMERGE: owner\nVERDICT: ok\nVERDICT: changes needed', false]]) {
      const res = await waiting({ login: makeGh(data), readRecord: file => file.includes(sha(205)) ? { Gemini: { pr: 205, ok: false, text } } : {} });
      assert.strictEqual(/gh pr merge 205 /.test(res.text), listed, text);
      if (listed) assert.match(res.text, /#205 .*only Gemini has a recorded review of this head/);
      if (listed) assert.match(res.text, /#205 .*leaves the merge to you \(MERGE: owner\): read it in reviews\//);
    }
    data.prs.ValorantApp.find(p => p.number === 202).state = 'closed'; // merged since the list was read
    assert.doesNotMatch((await waiting({ login: makeGh(data), readRecord })).text, /gh pr merge 202 /);
    const broken = await waiting({ login: makeGh(data), readRecord: () => { throw new Error('bad file'); } });
    assert.match(broken.text, /recorded reviews could not be read[\s\S]*Incomplete[\s\S]*Nothing is ready/);
    const noCi = await waiting({ login: makeGh({ ...data, failRuns: 205 }), readRecord });
    assert.strictEqual(noCi.ok, false);
    assert.doesNotMatch(noCi.text, /gh pr merge 205 /);
  }

  // Unreadable results, wrong bases, and incomplete replay cannot enter the command.
  {
    const sha = 'a'.repeat(40), pr = makePr('ValorantApp', 401, { sha });
    const prs = { ValorantApp: [pr] };
    const base = '##[group]Run python --base "origin/develop"\n';
    for (const extra of [
      { logs: { 'test-guard': '##[group]Run python --base "origin/main"\n2 finding(s)' } },
      { logs: { 'test-guard': base + 'unknown' } },
      { failLog: 'test-guard' }, { failLog: 'replay' },
      { logs: { replay: base + 'SKIPPED: unavailable' } },
      { logs: { replay: base + 'DIFFERENT: changed' } },
    ]) {
      const out = await waiting({ login: makeGh({ prs, ...extra }) });
      assert.doesNotMatch(out.text, /gh pr merge 401 /, JSON.stringify(extra));
    }
    pr.body = '## Check before release\nCheck the change';
    const different = await waiting({ login: makeGh({ prs, logs: { replay: base + 'DIFFERENT: changed' } }) });
    assert.match(different.text, /gh pr merge 401 /);
    assert.match(different.text, /DIFFERENT: changed/);
    const findings = base + '2 finding(s)';
    const both = await waiting({ login: makeGh({ prs, logs: { 'test-guard': findings, replay: base + 'DIFFERENT: changed' } }) });
    assert.match(both.text, /the test-weakening guard has findings/);
    assert.match(both.text, /DIFFERENT: changed/);
    assert.match(both.text, /gh pr merge 401 /);
    const skipped = await waiting({ login: makeGh({ prs, logs: { 'test-guard': findings, replay: base + 'SKIPPED: unavailable' } }) });
    assert.match(skipped.text, /the test-weakening guard has findings/);
    assert.match(skipped.text, /the replay was skipped/);
    assert.doesNotMatch(skipped.text, /gh pr merge 401 /);
    for (const failure of [{ failFiles: ['ValorantApp'] }, { failPrFiles: ['ValorantApp#401'] }]) {
      const out = await waiting({ login: makeGh({ prs, ...failure }) });
      assert.match(out.text, /Incomplete: could not read ValorantApp/);
      assert.doesNotMatch(out.text, /gh pr merge 401 /);
    }
    const doubled = await waiting({ login: makeGh({ prs }), readRecord: () => ({ Gemini: { pr: 401, ok: false, text: 'MERGE: owner\nVERDICT: changes needed\nVERDICT: changes needed' } }) });
    assert.doesNotMatch(doubled.text, /gh pr merge 401 /);
    const history = await waiting({ login: makeGh({ prs, failActivity: true }) });
    assert.match(history.text, /push history could not be read/);
    assert.doesNotMatch(history.text, /gh pr merge 401 /);
    const objection = await waiting({ login: makeGh({ prs }), readRecord: () => ({ Claude: { pr: 401, ok: false, text: 'MERGE: owner\nVERDICT: ok\nVERDICT: changes needed' } }) });
    assert.match(objection.text, /recorded review needs changes/);
    assert.doesNotMatch(objection.text, /gh pr merge 401 /);
    const calls = [];
    const down = await waiting({ login: makeGh({ prs, failGraph: true }, calls) });
    assert.strictEqual(calls.filter(a => /\/pulls\/401$/.test(a[1])).length, 0);
    assert.strictEqual((down.text.match(/ValorantApp:/g) || []).length, 1);
    pr.mergeable = null;
    let reads = 0;
    const gh = makeGh({ prs });
    const retry = await waiting({ login: () => { const run = gh(); return (...args) => {
      if (/\/pulls\/401$/.test(args[1]) && ++reads === 2) throw new Error('retry failed');
      return run(...args);
    }; }, wait: async () => {} });
    assert.strictEqual(reads, 2);
    assert.match(retry.text, /could not read PR/);
    assert.match(retry.text, /Incomplete: could not read ValorantApp/);
    assert.doesNotMatch(retry.text, /gh pr merge 401 /);
    pr.draft = true;
    let waits = 0;
    await waiting({ login: makeGh({ prs }), wait: async () => { waits++; } });
    assert.strictEqual(waits, 0);
    q.REPOS['manual-test'] = { merge: false, jobs: [] };
    q.REPOS['no-results-test'] = { jobs: [], results: false, guard: false };
    try {
      const manual = makePr('manual-test', 402, { sha: 'b'.repeat(40) });
      manual.mergeable = null;
      const plain = makePr('no-results-test', 403, { sha: 'c'.repeat(40) });
      const calls = [];
      const out = await waiting({ login: makeGh({ prs: { 'manual-test': [manual], 'no-results-test': [plain] } }, calls), wait: async () => { waits++; } });
      assert.strictEqual(waits, 0);
      assert.match(out.text, /gh pr merge 403 /);
      assert.ok(!calls.some(a => /\/actions\/jobs\//.test(a[1])));
    } finally {
      delete q.REPOS['manual-test'];
      delete q.REPOS['no-results-test'];
    }
  }

  console.log('waiting: ok');
}

main().catch(e => { console.error(e); process.exit(1); });
