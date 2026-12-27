require('./test-home');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { discord } = require('./notify');

test('Discord 400 responses retain address failures and drop only message failures', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-test-'));
  const file = path.join(dir, 'discord-webhook');
  const url = 'https://discord.com/api/webhooks/abc/secret';
  fs.writeFileSync(file, url);
  const errors = [], logs = [], oldError = console.error;
  console.error = text => errors.push(text);
  const log = entry => logs.push(entry);
  try {
    const messages = ['bad\nprivate second line', 'good'];
    let attempted = [];
    const reply = body => new Response(body, { status: 400 });
    const post = body => async (address, options) => {
      attempted.push(JSON.parse(options.body).content);
      return attempted.length === 1 ? reply(body) : new Response(null, { status: 204 });
    };
    assert.deepEqual(await discord(messages, { file, post: post('{"webhook_id":["not snowflake"]}'), log }), messages);
    assert.deepEqual(attempted, [messages[0]]);
    assert.match(errors.at(-1), new RegExp(file));
    assert.ok(!errors.join('\n').includes(url));
    attempted = [];
    assert.deepEqual(await discord(messages, { file, post: post('{"content":["invalid"]}'), log }), []);
    assert.deepEqual(attempted, messages);
    assert.equal(logs.length, 1);
    assert.match(JSON.stringify(logs[0]), /bad/);
    assert.doesNotMatch(JSON.stringify(logs[0]), /private second line|secret/);
    attempted = [];
    assert.deepEqual(await discord(messages, { file, post: post('not json'), log }), messages);
    assert.deepEqual(attempted, [messages[0]]);
    assert.match(errors.at(-1), new RegExp(file));
    attempted = [];
    assert.deepEqual(await discord(messages, { file, post: post('{"code":50006}'), log }), []);
    attempted = [];
    const newer = '{"code":50035,"errors":{"content":{"_errors":[]}}}';
    assert.deepEqual(await discord(messages, { file, post: post(newer), log: () => { throw new Error('disk full'); } }), []);
    assert.deepEqual(attempted, messages);
    attempted = [];
    assert.deepEqual(await discord(messages, { file, post: post('{"content":"' + 'x'.repeat(70000) + '"}'), log }), messages);
  } finally {
    console.error = oldError;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
