// Run with Playwright and an installed browser: node browser-extension/tests/article-resources.cjs [msedge|chrome]
// Set PMC_SNAPSHOT_DIR to replay PMC8094118.html, PMC11550832.html and frontiers-1981010.html offline.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {chromium} = require('playwright');
const {openArticle, openPanel, preapproveOptionalHost, until} = require('../../app/tests/browser_pmc_extension.cjs');

const extension = path.resolve(__dirname, '..');
const frontiers = 'https://www.frontiersin.org';
const doi = '10.3389/fimmu.2026.1981010';
const articleUrl = frontiers + '/journals/immunology/articles/' + doi + '/full';
const pdf = articleUrl.replace(/\/full$/, '/pdf');
const pmc = 'https://pmc.ncbi.nlm.nih.gov';
const pmcFiles = {
  fulltext: pmc + '/articles/PMC8094118/pdf/JCB_202009154.pdf',
  table: pmc + '/articles/instance/8094118/bin/JCB_202009154_TableS1.docx',
  supplement: pmc + '/articles/instance/8094118/bin/JCB_202009154_DataS1.pdf'
};

async function openPublisher(context) {
  const page = await context.newPage();
  if (process.env.PMC_SNAPSHOT_DIR) {
    const html = await fs.readFile(path.join(process.env.PMC_SNAPSHOT_DIR, 'frontiers-1981010.html'), 'utf8');
    const body = html.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '');
    await page.route('**/*', route => route.request().url() === articleUrl
      ? route.fulfill({contentType:'text/html; charset=utf-8', body}) : route.abort());
  }
  await page.goto(articleUrl, {waitUntil:'domcontentloaded', timeout:45000});
  await page.locator('.ArticleContent #s1 p').first().waitFor();
  return page;
}

async function checkSidebar(panel, id, expected, paragraphCount) {
  await panel.status('paper-meta', id);
  await until(() => panel.evaluate("!!document.getElementById('article-resources')?.getClientRects().length"),
    'visible article resources for ' + id);
  const {received, readingCount} = await panel.evaluate(`(async () => {
    const [tab] = await chrome.tabs.query({active:true, currentWindow:true});
    const read = includeResources => chrome.tabs.sendMessage(tab.id, {type:'pmc:read', includeResources});
    const [received, reading] = await Promise.all([read(true), read(false)]);
    return {received, readingCount:reading.article.paragraphs.length};
  })()`);
  assert.ok(received.ok);
  assert.equal(received.article.paragraphs.length, readingCount, 'file discovery preserves the normal reading');
  // Live PMC can hydrate inline media after the first read. Frozen pages also pin the pre-feature count.
  if (process.env.PMC_SNAPSHOT_DIR) assert.equal(readingCount, paragraphCount);
  else assert.ok(readingCount > 20, 'recognizable article body');
  assert.equal(received.article.paragraphs[0].section, 'Abstract');
  assert.ok(!Object.hasOwn(received.article, 'resources'), 'material links stay outside the model input');
  assert.deepEqual(received.resources.map(r => [r.kind, r.url]).sort(), Object.entries(expected).sort());
  assert.ok(received.resources.every(r => typeof r.label === 'string' && r.label.trim()));
  await panel.evaluate(`(() => {
    const list = document.getElementById('article-resources');
    if (!list.open) list.querySelector('summary').click();
  })()`);
  assert.equal(await panel.evaluate("document.querySelector('#resource-summary').textContent"),
    '论文文件（' + Object.keys(expected).length + '）');
  const displayed = await panel.evaluate(`Array.from(document.querySelectorAll('#resource-list a'), a =>
    ({url:a.href, name:a.textContent.trim(), target:a.target, visible:!!a.getClientRects().length}))`);
  assert.deepEqual(displayed.map(link => link.url).sort(), Object.values(expected).sort());
  assert.ok(displayed.every(link => link.name && link.visible && link.target === '_blank'));
}

async function run(channel) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'bioreader-article-links-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {channel, headless:true,
      ignoreDefaultArgs:['--disable-extensions'], args:['--enable-unsafe-extension-debugging']});
    context.setDefaultTimeout(25000);
    const cdp = await context.browser().newBrowserCDPSession();
    const downloads = path.join(profile, 'downloads');
    await fs.mkdir(downloads);
    await cdp.send('Browser.setDownloadBehavior', {behavior:'allow', downloadPath:downloads, eventsEnabled:true});
    const {id} = await cdp.send('Extensions.loadUnpacked', {path:extension});
    const paper = await openArticle(context, 'PMC8094118');
    const panel = await openPanel(context, cdp, id, paper);
    await checkSidebar(panel, 'PMC8094118', pmcFiles, 128);
    await panel.click('download-resources');
    const filename = await until(async () => (await fs.readdir(downloads)).find(name => name.endsWith('.md')), 'downloaded materials list');
    const markdown = await fs.readFile(path.join(downloads, filename), 'utf8');
    assert.ok(markdown.includes('PLCγ1 promotes phase separation of T cell signaling components'));
    for (const link of [paper.url(), ...Object.values(pmcFiles)]) assert.ok(markdown.includes(link), link);

    // Capture the actual navigation to the Word file without relying on a binary download or a CDN redirect.
    await context.route(pmcFiles.table, route => route.fulfill({contentType:'text/plain', body:'Test attachment destination'}));
    const navigation = context.waitForEvent('request', request => request.isNavigationRequest() && request.url() === pmcFiles.table);
    const tab = context.waitForEvent('page');
    await panel.evaluate(`document.querySelector('#resource-list a[href="${pmcFiles.table}"]').click()`);
    const [resourceTab] = await Promise.all([tab, navigation]);
    assert.equal(await resourceTab.locator('body').innerText(), 'Test attachment destination');
    assert.equal(paper.url(), pmc + '/articles/PMC8094118/');
    await resourceTab.close();

    const publisher = await openPublisher(context);
    await until(() => panel.evaluate("!!document.querySelector('#grant-frontiers')?.getClientRects().length"), 'Frontiers site permission');
    await preapproveOptionalHost(context, channel, id, frontiers + '/*');
    await publisher.bringToFront();
    await panel.click('grant-frontiers');
    await checkSidebar(panel, doi, {fulltext:pdf}, 42);
    await openArticle(context, 'PMC11550832');
    await panel.status('paper-meta', 'PMC11550832');
    const peerReviewUrl = pmc + '/articles/instance/11550832/bin/41467_2024_54081_MOESM2_ESM.pdf';
    const review = await panel.evaluate(`Array.from(document.querySelectorAll('#resource-list li'))
      .filter(li => li.querySelector('a').href === '${peerReviewUrl}').map(li => li.textContent)`);
    assert.equal(review.length, 1, 'deduplicated peer review file');
    assert.match(review[0], /同行评议/);
    await paper.bringToFront();
    await checkSidebar(panel, 'PMC8094118', pmcFiles, 128);
    assert.equal(await panel.evaluate("document.getElementById('model-key').value"), '');
    assert.equal(await panel.evaluate("document.getElementById('pair-code').value"), '');
    console.log(channel, context.browser().version(), 'native sidebar: PMC PDF, Word table, data PDF and peer review file; Frontiers PDF only; Markdown export, attachment navigation, tab isolation and original paragraph counts passed');
  } finally {
    if (context) await context.close();
    await fs.rm(profile, {recursive:true, force:true});
  }
}

run(process.argv[2] || 'msedge').catch(error => { console.error(error); process.exitCode = 1; });
