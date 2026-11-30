// Run with Playwright and an installed browser: node browser-extension/tests/frontiers.cjs [msedge|chrome]
// For offline replay, PMC_SNAPSHOT_DIR should contain frontiers-1981010.html and PMC13697309.html.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {chromium} = require('playwright');
const {openArticle, openPanel, preapproveOptionalHost, until} = require('../../app/tests/browser_pmc_extension.cjs');
const {mockCompletions, checkReading} = require('./standalone-depth.cjs');

const extension = path.resolve(__dirname, '..');
const doi = '10.3389/fimmu.2026.1981010';
const publisher = 'https://www.frontiersin.org';
const paperUrl = publisher + '/journals/immunology/articles/' + doi + '/full';
const heading = 'Functional single-cell omics';
const endpoint = 'https://api.deepseek.com/chat/completions';

async function openFrontiers(context) {
  const paper = await context.newPage();
  if (process.env.PMC_SNAPSHOT_DIR) {
    const source = await fs.readFile(path.join(process.env.PMC_SNAPSHOT_DIR, 'frontiers-1981010.html'), 'utf8');
    const body = source.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '');
    await paper.route('**/*', route => route.request().url() === paperUrl
      ? route.fulfill({contentType:'text/html; charset=utf-8', body}) : route.abort());
  }
  await paper.goto(paperUrl, {waitUntil:'domcontentloaded', timeout:45000});
  await paper.locator('.ArticleContent #s1 p').first().waitFor();
  return paper;
}

async function seedLegacyPmcReading(context, id, paper) {
  // Copied layout of the v1 extension database. Seed it before opening the new sidebar.
  const article = await paper.evaluate(() => ({
    pmcid:'PMC13697309', url:location.href, doi:document.querySelector('meta[name="citation_doi"]').content,
    title:document.querySelector('meta[name="citation_title"]').content,
    paragraphs:[{id:'P1', section:'Abstract', text:document.querySelector('.main-article-body .abstract p').textContent.trim().replace(/\s+/g, ' ')}]
  }));
  assert.equal(article.doi, doi);
  const isOurs = w => w.url().startsWith('chrome-extension://' + id + '/');
  const worker = context.serviceWorkers().find(isOurs) || await context.waitForEvent('serviceworker', isOurs);
  await worker.evaluate(async a => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('bioreader-pmc', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('articles');
        request.result.createObjectStore('records', {keyPath:'id'}).createIndex('pmcid', 'pmcid');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['articles','records'], 'readwrite');
        tx.objectStore('articles').put(a, 'old-snapshot');
        tx.objectStore('records').put({id:'old-reading', pmcid:a.pmcid, mode:'article', snapshot:'old-snapshot',
          question:'', selection:null, created:1, markdown:'旧版解读 [P1]。'});
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    } finally { db.close(); }
  }, article);
}

async function run(channel) {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'bioreader-frontiers-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(path.join(work, 'profile'), {
      channel, headless:true, ignoreDefaultArgs:['--disable-extensions'],
      args:['--enable-unsafe-extension-debugging'], acceptDownloads:true
    });
    context.setDefaultTimeout(25000);
    const cdp = await context.browser().newBrowserCDPSession();
    const downloads = path.join(work, 'downloads');
    await fs.mkdir(downloads);
    await cdp.send('Browser.setDownloadBehavior', {behavior:'allow', downloadPath:downloads, eventsEnabled:true});
    const {id} = await cdp.send('Extensions.loadUnpacked', {path:extension});
    const pmc = await openArticle(context, 'PMC13697309');
    await seedLegacyPmcReading(context, id, pmc);
    const paper = await openFrontiers(context);
    const panel = await openPanel(context, cdp, id, paper);
    await until(() => panel.evaluate("!!document.querySelector('#grant-frontiers')?.getClientRects().length"), 'site permission button');
    await preapproveOptionalHost(context, channel, id, publisher + '/*');
    await paper.bringToFront();
    await panel.click('grant-frontiers');
    await panel.status('paper-title', heading);
    assert.equal(await panel.evaluate("document.querySelectorAll('#history option').length"), 0);
    const article = await panel.evaluate(`(async () => {
      const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
      return (await chrome.tabs.sendMessage(tab.id, {type:'pmc:read'})).article;
    })()`);
    assert.equal(article.doi, doi);
    assert.equal(article.url, paperUrl);
    const records = article.paragraphs;
    assert.ok(records.length > 20);
    const sections = records.map(p => p.section);
    for (const section of [/Abstract/i, /Introduction/i, /Conclusion/i]) assert.ok(sections.some(s => section.test(s)), String(section));
    assert.ok(!sections.some(s => /^(?:References|Statements|About us)$/i.test(s)));
    assert.ok(records.some(p => /spatial characteristics in three gynecological cancers/i.test(p.text)), 'original table caption');
    await panel.evaluate('(' + mockCompletions.toString() + ')(' + JSON.stringify(endpoint) + ')');
    await preapproveOptionalHost(context, channel, id, new URL(endpoint).origin + '/*');
    await paper.bringToFront();
    await panel.value('model-key', 'test-only-frontiers');
    await panel.click('model-save');
    await until(() => panel.evaluate("document.getElementById('connection').hidden"), 'standalone model configuration');
    const quick = await checkReading(panel, paper, 'whole-mode', '速读', records);
    const deep = await checkReading(panel, paper, 'deep-mode', '精读', records);
    assert.equal(quick.calls, 1);
    assert.ok(quick.covered.size < records.length);
    assert.deepEqual(deep.covered, new Set(records.map(p => p.id)));

    const source = paper.locator('.ArticleContent #s1 p').filter({hasText:'The therapeutic predicament'}).first();
    const selected = await source.evaluate(p => {
      const node = document.createTreeWalker(p, NodeFilter.SHOW_TEXT).nextNode();
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, Math.min(60, node.length));
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return range.toString();
    });
    await panel.click('selection-mode');
    await panel.status('selected-text', selected);
    const question = '本段提出了什么问题？';
    await panel.value('question', question);
    const passage = await checkReading(panel, paper, 'selection-mode', question, records);
    const chosen = records.find(p => p.text.includes(selected));
    assert.ok(chosen);
    assert.deepEqual(passage.covered, new Set([chosen.id]));
    await panel.click('download');
    const name = await until(async () => (await fs.readdir(downloads)).find(f => f.endsWith('.md')), 'publisher Markdown');
    const md = await fs.readFile(path.join(downloads, name), 'utf8');
    for (const expected of [paperUrl, doi, selected, question, '### ' + chosen.id, paperUrl + '#']) assert.ok(md.includes(expected), expected);
    assert.ok(!md.includes('https://pmc.ncbi.nlm.nih.gov/articles/'));

    await panel.click('font-toggle');
    await panel.evaluate("(() => {const s=document.getElementById('article-font-size'); s.value='22'; s.dispatchEvent(new Event('change'));})()");
    await until(() => source.evaluate(p => getComputedStyle(p).fontSize === '22px'), 'publisher typography');
    await panel.click('font-reset');
    await pmc.bringToFront();
    await panel.status('paper-meta', 'PMC13697309');
    await panel.status('answer', '旧版解读');
    assert.equal(await panel.evaluate("document.querySelectorAll('#history option').length"), 1, 'only the migrated record belongs to the PMC page');
    await panel.evaluate("document.querySelector('#answer .ref').click()");
    await panel.status('record-status', '已在原文中定位 P1');
    await paper.bringToFront();
    await panel.status('paper-meta', doi);
    await panel.status('history', question);
    // Third-party resources can delay the window load event for over a minute
    // even though the article text and its historical citation are ready.
    await paper.reload({waitUntil:'domcontentloaded', timeout:45000});
    await source.waitFor();
    assert.equal(await panel.evaluate("document.querySelectorAll('#history option').length"), 3);
    await until(() => panel.evaluate(`document.querySelector('#history option:checked')?.textContent.includes(${JSON.stringify(question)})
      && document.querySelector('#answer .ref')?.dataset.sourceId === ${JSON.stringify(chosen.id)}`), 'restored selection rendered');
    await panel.evaluate("document.querySelector('#answer .ref').click()");
    await until(() => source.evaluate(p => p.getAnimations().some(a => a.id === 'bioreader-pmc-citation')),
      'historical citation on reloaded original').catch(async error => {
      throw Error(error.message + ': ' + await panel.evaluate("document.getElementById('record-status').textContent"));
    });
    console.log(channel, context.browser().version(), doi, records.length, 'passages; quick', quick.covered.size, 'in', quick.calls,
      'call; deep', deep.covered.size, 'in', deep.calls, 'calls; selection', chosen.id, 'jumped on live and reloaded DOM; Markdown, fonts, PMC isolation passed');
  } finally {
    if (context) await context.close();
    await fs.rm(work, {recursive:true, force:true});
  }
}
run(process.argv[2] || 'msedge').catch(error => { console.error(error); process.exitCode = 1; });
