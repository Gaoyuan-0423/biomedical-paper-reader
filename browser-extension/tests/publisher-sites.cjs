// Run with Playwright and an installed browser: node browser-extension/tests/publisher-sites.cjs [msedge|chrome].
// For offline replay, provide plos.html, nature.html, springer.html and locked.html in PUBLISHER_SNAPSHOT_DIR.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {chromium} = require('playwright');
const {openPanel, preapproveOptionalHost, until} = require('../../app/tests/browser_pmc_extension.cjs');
const {mockCompletions, checkReading} = require('./standalone-depth.cjs');

const publisherPages = [
  {site:'plos', url:'https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0306439', doi:'10.1371/journal.pone.0306439'},
  {site:'nature', url:'https://www.nature.com/articles/s41598-024-54977-y', doi:'10.1038/s41598-024-54977-y'},
  {site:'springer', url:'https://link.springer.com/article/10.1186/s12877-024-05362-x', doi:'10.1186/s12877-024-05362-x'}
];
const locked = {site:'locked', url:'https://www.nature.com/articles/171737a0'};
const endpoint = 'https://api.deepseek.com/chat/completions';

async function openPage(context, article) {
  const page = await context.newPage();
  if (process.env.PUBLISHER_SNAPSHOT_DIR) {
    const html = await fs.readFile(path.join(process.env.PUBLISHER_SNAPSHOT_DIR, article.site + '.html'), 'utf8');
    const body = html.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '');
    await page.route('**/*', route => route.request().url() === article.url
      ? route.fulfill({contentType:'text/html; charset=utf-8', body}) : route.abort());
  }
  await page.goto(article.url, {waitUntil:'commit', timeout:50000});
  // PLOS can finish rendering the full paper before third-party scripts release DOMContentLoaded.
  const endOfPaper = article.site === 'plos' ? '#artText #references' : 'article .c-article-references';
  await page.locator(endOfPaper).first().waitFor({state:'attached', timeout:50000});
  return page;
}

async function selectPassage(page, paragraphs) {
  return page.evaluate(records => {
    for (const p of document.querySelectorAll('p')) {
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent.match(/[A-Za-z][^\r\n]{45,65}/)?.[0].trim();
        if (!text || !p.checkVisibility()) continue;
        const matches = records.filter(item => item.text.includes(text));
        // Structured abstracts can repeat a sentence from the methods verbatim.
        if (matches.length !== 1 || /^abstract\b/i.test(matches[0].section) ||
            !/method|study setting/i.test(matches[0].section)) continue;
        const range = document.createRange();
        const start = node.textContent.indexOf(text);
        range.setStart(node, start);
        range.setEnd(node, start + text.length);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        return {text, id:matches[0].id};
      }
    }
    throw Error('Could not select a visible methods passage in the publisher document');
  }, paragraphs);
}

async function run(channel) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'bioreader-publisher-test-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {channel, headless:true,
      ignoreDefaultArgs:['--disable-extensions'], args:['--enable-unsafe-extension-debugging']});
    const cdp = await context.browser().newBrowserCDPSession();
    const {id} = await cdp.send('Extensions.loadUnpacked', {path:path.resolve(__dirname, '..')});
    const downloads = path.join(profile, 'downloads');
    await fs.mkdir(downloads);
    await cdp.send('Browser.setDownloadBehavior', {behavior:'allow', downloadPath:downloads});
    let panel;
    for (const article of publisherPages) {
      const paper = await openPage(context, article);
      if (!panel) panel = await openPanel(context, cdp, id, paper);
      const grant = 'grant-' + article.site;
      await until(() => panel.evaluate('Boolean(document.getElementById(' + JSON.stringify(grant) +
        ')?.getClientRects().length)'), 'grant for ' + article.site);
      await preapproveOptionalHost(context, channel, id, new URL(article.url).origin + '/*');
      await paper.bringToFront();
      await panel.click(grant);
      await panel.status('paper-meta', article.doi).catch(async error => {
        throw Error(error.message + ' / ' + await panel.evaluate("document.getElementById('page-status').textContent"));
      });
      for (const remaining of publisherPages.slice(publisherPages.indexOf(article) + 1)) {
        const origin = new URL(remaining.url).origin + '/*';
        assert.equal(await panel.evaluate('chrome.permissions.contains({origins:[' + JSON.stringify(origin) + ']})'),
          false, 'granting ' + article.site + ' does not grant ' + remaining.site);
      }
      assert.equal(await panel.evaluate("document.getElementById('history').options.length"), 0);
      const data = await panel.evaluate(`(async () => {
        const [tab] = await chrome.tabs.query({active:true, currentWindow:true});
        return chrome.tabs.sendMessage(tab.id, {type:'pmc:read'});
      })()`);
      assert.equal(data.article.doi, article.doi);
      assert.equal(data.article.url, article.url);
      const records = data.article.paragraphs;
      assert.ok(records.length > 20);
      for (const heading of [/abstract/i, /method/i, /result/i, /discussion/i]) {
        assert.ok(records.some(p => heading.test(p.section)), article.site + ' ' + heading);
      }
      assert.ok(!records.some(p => /^(references|similar content being viewed|about this article|authors? and affiliations)\b/i.test(p.section)));
      assert.ok(data.resources.some(r => r.kind === 'fulltext'), 'article PDF');
      if (article.site === 'plos') assert.ok(data.resources.some(r => r.kind === 'table'), 'PLOS supplementary table');
      if (article === publisherPages[0]) {
        await panel.evaluate('(' + mockCompletions.toString() + ')(' + JSON.stringify(endpoint) + ')');
        await preapproveOptionalHost(context, channel, id, new URL(endpoint).origin + '/*');
        await paper.bringToFront();
        await panel.value('model-key', 'test-only-publisher-sites');
        await panel.click('model-save');
        await until(() => panel.evaluate("document.getElementById('connection').hidden"), 'model configured');
      }
      const quick = await checkReading(panel, paper, 'whole-mode', '速读', records);
      const deep = await checkReading(panel, paper, 'deep-mode', '精读', records);
      assert.deepEqual(deep.covered, new Set(records.map(p => p.id)));
      await paper.bringToFront();
      const selected = await selectPassage(paper, records);
      await panel.click('selection-mode');
      await panel.status('selected-text', selected.text);
      const question = '解释所选原文的方法。';
      await panel.value('question', question);
      const answer = await checkReading(panel, paper, 'selection-mode', question, records);
      assert.deepEqual([...answer.covered], [selected.id]);
      await panel.click('download');
      const filename = await until(async () => (await fs.readdir(downloads)).find(n => n.endsWith('.md')), 'download');
      const md = await fs.readFile(path.join(downloads, filename), 'utf8');
      assert.ok(md.includes(article.url) && md.includes(selected.text) && md.includes(article.doi));
      await fs.unlink(path.join(downloads, filename));
      await panel.click('font-toggle');
      await panel.evaluate("(() => {const s=document.getElementById('article-font-size'); s.value='22'; s.dispatchEvent(new Event('change'));})()");
      const source = paper.locator('p').filter({hasText:selected.text}).first();
      await until(() => source.evaluate(p => getComputedStyle(p).fontSize === '22px'), 'publisher text size').catch(async error => {
        const state = await source.evaluate(p => ({
          ready:document.readyState, applied:p.closest('[data-bioreader-pmc-size]')?.getAttribute('style'),
          sheet:getComputedStyle(document.documentElement).getPropertyValue('--bioreader-pmc-type-sheet'),
          size:getComputedStyle(p).fontSize
        }));
        throw Error(article.site + ' ' + error.message + ' ' + JSON.stringify(state));
      });
      await panel.click('font-reset');
      await panel.click('font-toggle');
      console.log(channel, article.site, article.doi, records.length, 'passages,', data.resources.length, 'files, quick',
        quick.covered.size, 'deep', deep.covered.size, 'selected', selected.id, 'and verified citation, Markdown and fonts.');
    }
    await openPage(context, locked);
    await until(() => panel.evaluate("document.getElementById('workspace').hidden && " +
      "/摘要|订阅|无权|未开放|未找到.*正文|未提供.*全文|无法读取.*全文/.test(document.getElementById('page-status').textContent)"), 'subscription preview rejected');
    console.log(channel, 'Nature subscription preview rejected:', await panel.evaluate("document.getElementById('page-status').textContent"));
  } finally {
    if (context) await context.close();
    await fs.rm(profile, {recursive:true, force:true});
  }
}

run(process.argv[2] || 'msedge').catch(error => { console.error(error); process.exitCode = 1; });
