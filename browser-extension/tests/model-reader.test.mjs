import assert from 'node:assert/strict';
import test from 'node:test';
import {analyzeWithModel} from '../model-reader.mjs';

const config = {provider: 'deepseek', model: 'deepseek-flash'};
const key = 'fake-private-model-key';
const article = {
  pmcid: 'PMC12345', url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC12345/', title: 'Private cohort title',
  paragraphs: [
    {id: 'P1', section: 'Overview', text: 'Unselected start. 纳入 40 例患者。'},
    {id: 'P2', section: 'Methods', text: 'Consent was obtained. Unselected tail.'},
    {id: 'P3', section: 'Outcomes', text: 'A third unselected paragraph.'},
  ],
};
const input = {mode: 'article', article};
const selection = {text: '纳入 40 例患者。\nConsent was obtained.', paragraphIds: ['P1', 'P2']};
const selected = {...input, mode: 'selection', selection, question: 'What does this imply? 用中文解释。'};

function reply(content, reason = 'stop') {
  return Response.json({choices: [{finish_reason: reason, message: {content, reasoning_content: 'private reasoning'}}]});
}

test('selection sends exactly the chosen Chinese and English text to the permitted endpoint', async t => {
  const permissions = [];
  t.after(() => { delete globalThis.chrome; });
  globalThis.chrome = {permissions: {contains: async grant => { permissions.push(grant); return true; }}};
  let count = 0;
  const result = await analyzeWithModel(selected, {...config, endpoint: 'https://unused.invalid/'}, key, {
    fetchImpl: async (url, options) => {
      count++;
      assert.equal(url, 'https://api.deepseek.com/chat/completions');
      assert.equal(options.headers.Authorization, 'Bearer ' + key);
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.referrerPolicy, 'no-referrer');
      const body = JSON.parse(options.body);
      assert.equal(body.model, 'deepseek-flash');
      assert.equal(body.stream, false);
      assert.equal(body.reasoning_effort, 'low');
      assert.ok(body.max_tokens >= 8192);
      assert.ok(!options.body.includes(key));
      const prompt = body.messages[1].content;
      for (const expected of ['[P1]\n纳入 40 例患者。', '[P2]\nConsent was obtained.', selected.question]) {
        assert.ok(prompt.includes(expected), expected);
      }
      for (const other of ['Unselected', article.title, 'P3', 'Outcomes', 'Overview', 'Methods', article.url, article.pmcid]) {
        assert.ok(!prompt.includes(other), other);
      }
      return reply('这项研究纳入 40 例，并取得了知情同意 [P1, P2]。');
    },
  });
  assert.equal(count, 1);
  assert.deepEqual(permissions, [{origins: ['https://api.deepseek.com/*']}]);
  assert.match(result.markdown, /网页选区，共 2 段/);
  assert.match(result.markdown, /\[P1\]\[P2\]/);
  assert.doesNotMatch(result.markdown, /private reasoning/);
});

test('defaults and user model names stay on their individual official endpoints', async () => {
  for (const [provider, name, expectedModel, endpoint] of [
    ['zhipu', '', 'glm-5.3-flash', 'https://open.bigmodel.cn/api/paas/v4/chat/completions'],
    ['deepseek', 'my-configured-model', 'my-configured-model', 'https://api.deepseek.com/chat/completions'],
  ]) {
    const result = await analyzeWithModel(input, {provider, model: name, baseUrl: 'https://other.invalid/'}, key, {
      fetchImpl: async (url, options) => {
        assert.equal(url, endpoint);
        const body = JSON.parse(options.body);
        assert.equal(body.model, expectedModel);
        assert.ok(body.messages[1].content.includes(article.title));
        assert.ok(body.messages[1].content.includes(article.paragraphs[2].text));
        if (expectedModel === 'my-configured-model') assert.ok(!('reasoning_effort' in body));
        return reply('Some result [P3].');
      },
    });
    assert.match(result.markdown, /网页已提取正文，共 3 段/);
  }
});

test('missing permissions, invalid settings and stale selections never reach a provider', async t => {
  let calls = 0;
  const offline = {fetchImpl: () => { calls++; throw Error('unexpected network call'); }};
  t.after(() => { delete globalThis.chrome; });
  globalThis.chrome = {permissions: {contains: async () => false}};
  await assert.rejects(analyzeWithModel(input, config, key, offline), /权限/);
  globalThis.chrome.permissions.contains = async () => { throw Error('secret failure'); };
  await assert.rejects(analyzeWithModel(input, config, key, offline), /权限/);
  await assert.rejects(analyzeWithModel(input, {provider: 'https://evil.invalid/'}, key, offline), /服务/);
  await assert.rejects(analyzeWithModel(input, config, 'key\nheader', offline), /API Key/);
  for (const range of [null, {text: 'Consent', paragraphIds: ['P1']},
    {text: '同意', paragraphIds: ['P0']}, {text: 'Consent', paragraphIds: ['P1', 'P3']},
    {text: 'Consent', paragraphIds: ['P1', 'P2']}, {text: 'Consent', paragraphIds: ['P2', 'P1']}]) {
    await assert.rejects(analyzeWithModel({...selected, selection: range}, config, key, offline), /选/);
  }
  await assert.rejects(analyzeWithModel({...input, article: {...article, pmcid: 'PMC111'}}, config, key, offline), /论文来源/);
  await assert.rejects(analyzeWithModel({...input, reading_depth: 'turbo'}, config, key, offline), /速读或精读/);
  assert.equal(calls, 0);
});

test('long articles process every source and synthesize only validated references', async () => {
  const paragraphs = Array.from({length: 5}, (_, i) =>
    ({id: 'P' + (i + 1), section: '编号' + i, text: 'START' + i + '龙'.repeat(13000) + '🧬END' + i}));
  const materials = [];
  const result = await analyzeWithModel({...input, article: {...article, paragraphs}}, config, key, {
    fetchImpl: async (_, options) => {
      const message = JSON.parse(options.body).messages[1].content;
      const material = message.split('<资料>\n')[1].split('\n</资料>')[0];
      materials.push(material);
      const refs = Array.from(material.matchAll(/\[P\d+\]/g), match => match[0]);
      return reply('Evidence ' + refs.join(''));
    },
  });
  assert.equal(materials.length, 6);
  for (let i = 0; i < 5; i++) {
    assert.ok(materials[i].includes('START' + i));
    assert.ok(materials[i].includes('🧬END' + i));
    assert.ok(materials.at(-1).includes('[P' + (i + 1) + ']'));
  }
  assert.match(result.markdown, /按 5 组整理后综合/);
  assert.match(result.markdown, /\[P5\]/);
  const source = {...input, article: {...article, paragraphs: paragraphs.slice(0, 2)}};
  let calls = 0;
  await assert.rejects(analyzeWithModel(source, config, key, {
    fetchImpl: async () => { calls++; return reply('Forged [P2]'); },
  }), /引用/);
  assert.equal(calls, 2);
});

test('quick and deep use different prompts and report the material actually read', async () => {
  const sections = {0: 'Abstract', 12: 'Methods', 24: 'Results', 36: 'Limitations', 42: 'Discussion', 49: 'Conclusions'};
  const paragraphs = Array.from({length: 51}, (_, i) => ({id: 'P' + (i + 1), section: sections[i] || '专题',
    text: 'START' + i + ' ' + 'a'.repeat(950) + 'END' + i}));
  for (const [depth, sources] of [['quick', paragraphs], ['quick', article.paragraphs], ['deep', article.paragraphs]]) {
    let calls = 0;
    const answer = await analyzeWithModel({...input, reading_depth: depth, article: {...article, paragraphs: sources}}, config, key, {
      fetchImpl: async (_, options) => {
        calls++;
        const {messages, max_tokens} = JSON.parse(options.body);
        assert.equal(max_tokens, depth === 'quick' ? 8192 : 16384);
        const prompt = messages[1].content;
        assert.match(prompt, depth === 'quick' ? /速读.*300 字/ : /精读.*设计与方法/);
        const material = prompt.split('<资料>\n')[1].split('\n</资料>')[0];
        if (sources === paragraphs) {
          assert.ok(material.length <= 12000);
          const ids = [...material.matchAll(/^\[P(\d+)\]/gm)].map(m => Number(m[1]));
          assert.equal(ids.length, 12);
          assert.deepEqual(ids, [...ids].sort((a,b) => a-b));
          for (const index of Object.keys(sections).map(Number)) assert.ok(ids.includes(index + 1));
          assert.ok(!material.includes('END'));
        } else {
          for (const p of sources) assert.ok(material.includes(p.text));
        }
        return reply('证据 [P1]。');
      },
    });
    assert.equal(calls, 1);
    if (sources === paragraphs) assert.match(answer.markdown, /共 51 段，速读节选其中 12 段（长段取段首）/);
    else assert.match(answer.markdown, /共 3 段。/);
  }
});

test('normalizes lists and ranges only when every expanded paragraph is in the current batch', async () => {
  const text = '结果 【ｐ１–Ｐ３】，另见 ［ P1，p 2、3 ］。参见 `[p3]`。蛋白 (p53)。';
  const answer = await analyzeWithModel(input, config, key, {fetchImpl: async () => reply(text)});
  assert.ok(answer.markdown.endsWith('结果 [P1][P2][P3]，另见 [P1][P2][P3]。参见 [P3]。蛋白 (p53)。'));
  const sparse = {...input, article: {...article, paragraphs: [article.paragraphs[0], article.paragraphs[2]]}};
  await assert.rejects(analyzeWithModel(sparse, config, key, {fetchImpl: async () => reply('证据 [P1–P3]。')}),
    /P2 不在本次/);
});

test('repairs just the failing group once, keeping the other summaries and checking the new citations', async () => {
  const paragraphs = Array.from({length: 2}, (_, i) => ({id: 'P' + (41 + i), text: '龙'.repeat(14000) + i}));
  const inputs = [];
  const replies = ['First [P41]', 'Wrong [P7]', 'Second [P42]', 'Both [P41-42]'];
  const result = await analyzeWithModel({...input, reading_depth: 'deep', article: {...article, paragraphs}}, config, key, {
    fetchImpl: async (_, options) => {
      const {messages} = JSON.parse(options.body);
      const index = inputs.length;
      assert.ok(!messages[0].content.includes('[P7]'));
      assert.match(messages[0].content, index === 0 ? /\[P41\]/ : /\[P42\]/);
      if (index === 2) assert.match(messages[0].content, /上次答复/);
      inputs.push(messages[1].content);
      return reply(replies[index]);
    },
  });
  assert.equal(inputs.length, 4);
  assert.equal(inputs[1], inputs[2]);
  assert.ok(!inputs[3].includes('Wrong'));
  assert.ok(result.markdown.endsWith('Both [P41][P42]'));
});

test('a citation before a parenthesized confidence interval remains clickable', async () => {
  const original = '结论 [P1] (95% CI 1.2–3.4)，第二组 [P2](95% CI 2–4)。';
  const result = await analyzeWithModel(input, config, key, {fetchImpl: async () => reply(original)});
  assert.ok(result.markdown.endsWith(original));
});

test('unwraps only standalone inline-code citation labels and preserves normal code', async () => {
  const ordinary = ['`compute(values[P2])`', '``literal `[P1]` inside code``', '```js', 'sample = `[P1]`;', '```'].join('\n');
  const original = '观察结果 `[P2]`。\n' + ordinary;
  const result = await analyzeWithModel(input, config, key, {fetchImpl: async () => reply(original)});
  assert.ok(result.markdown.endsWith('观察结果 [P2]。\n' + ordinary));
  await assert.rejects(analyzeWithModel(input, config, key, {fetchImpl: async () => reply(ordinary)}), /引用/);
});

test('reject unsupported paragraph references and do not publish partial or reasoning-only replies', async () => {
  for (const [make, error] of [
    [() => reply('An invalid source [P99]'), /引用/],
    [() => reply('No source'), /引用/],
    [() => reply('Range [P3–P1] and [P2]'), /引用区间倒序/],
    [() => reply('Range [P1–100000] and [P2]'), /过长/],
    [() => reply('Malformed [P1 or P2] and [P2]'), /引用格式/],
    [() => reply('Range ［P1-P3】 and [P2]'), /括号不成对/],
    [() => reply('证据 [P1] 与 [P99'), /括号不成对/],
    [() => reply('See [P2](https://unrelated.invalid/)'), /引用/],
    [() => reply('[证据 [P1]](https://unrelated.invalid/)'), /Markdown 链接/],
    [() => reply('[P2][source]\n\n[source]: https://unrelated.invalid/'), /Markdown 链接/],
    [() => reply('[P2]\n\n[P2]: https://unrelated.invalid/'), /Markdown 链接/],
    [() => reply('Incomplete [P1]', 'length'), /上限/],
    [() => reply('Filtered [P1]', 'content_filter'), /未完成/],
    [() => reply('  '), /回答正文/],
    [() => Response.json({choices: [{message: {content: 'No reason [P1]'}}]}), /未完成/],
    [() => Response.json({error: {message: key}}), /未返回有效/],
    [() => new Response('<broken ' + key + '>'), /无法解析/],
    [() => reply('Secret ' + key + ' [P1]'), /凭据/],
  ]) {
    await assert.rejects(analyzeWithModel(input, config, key, {fetchImpl: async () => make()}),
      err => error.test(err.message) && !err.message.includes(key));
  }
});

test('provider and network failures omit keys, raw upstream messages and article text', async () => {
  for (const [status, hint] of [[401,/API Key/],[403,/权限/],[402,/余额/],[404,/模型/],[429,/额度/],[503,/服务/]]) {
    let bodyRead = false;
    await assert.rejects(analyzeWithModel(input, config, key, {fetchImpl: async () => ({
      ok: false, status, json: async () => { bodyRead = true; return {error: {message: key + article.title}}; },
    })}), err => hint.test(err.message) && !err.message.includes(key) && !err.message.includes(article.title));
    assert.equal(bodyRead, false);
  }
  for (const fetchImpl of [async () => { throw Error(key + article.title); },
    async () => ({ok: true, redirected: true, url: 'https://elsewhere.invalid/', json: () => assert.fail('unexpected read')})]) {
    await assert.rejects(analyzeWithModel(input, config, key, {fetchImpl}),
      err => !err.message.includes(key) && !err.message.includes(article.title));
  }
});

test('external cancellation before/during a request and per-request timeout are distinguished', async t => {
  const controller = new AbortController();
  controller.abort(key);
  await assert.rejects(analyzeWithModel(input, config, key, {
    signal: controller.signal, fetchImpl: () => assert.fail('network after cancellation'),
  }), /已取消/);
  const during = new AbortController();
  await assert.rejects(analyzeWithModel(input, config, key, {signal: during.signal, fetchImpl: async (_, options) => {
    during.abort(key);
    assert.ok(options.signal.aborted);
    throw Error(key);
  }}), /已取消/);
  t.mock.method(globalThis, 'setTimeout', handler => { queueMicrotask(handler); return 0; });
  await assert.rejects(analyzeWithModel(input, config, key, {
    fetchImpl: (_, {signal}) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error(key)))),
  }), /超时/);
});
