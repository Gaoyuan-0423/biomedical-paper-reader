// Run with installed Chrome/Edge, a recent Playwright, and a temporary browser profile.
// An isolated loopback fixture exercises transport without using a model key or personal library.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {chromium} = require('playwright');
const {preapproveOptionalHost} = require('../../app/tests/browser_pmc_extension.cjs');

const extension = path.resolve(__dirname, '..');
const token = 'a'.repeat(64);
const base = id => 'https://pmc.ncbi.nlm.nih.gov/articles/' + id + '/';
function fixture(id) {
  return '<!doctype html><meta name="citation_title" content="Paper ' + id + '">' +
    '<link rel="canonical" href="' + base(id) + '"><style>body{font:17px/1.5 Arial,sans-serif}</style>' +
    '<nav>PMC navigation</nav><article><h1>Paper ' + id + '</h1>' +
    '<section class="body main-article-body"><section class="abstract" id="abs"><h2>Abstract</h2><p>One short overview about ' + id +
    '.</p></section><section id="results"><h2>Results</h2><p id="observed">Original finding from ' + id + '.</p></section></section></article>';
}

function startBackend() {
  const received = [];
  const saves = new Set();
  let offline = false;
  const server = http.createServer(async (req, res) => {
    if (offline) { res.destroy(); return; }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {'Access-Control-Allow-Origin': req.headers.origin, 'Access-Control-Allow-Methods':'POST',
        'Access-Control-Allow-Headers':'Authorization, Content-Type'}).end();
      return;
    }
    if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(403).end('{}'); return; }
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts));
    received.push({...body, operation:req.url});
    res.setHeader('Content-Type','application/json');
    if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin',req.headers.origin);
    if (req.url.endsWith('/analyze')) {
      const id = body.selection?.paragraphIds[0] || 'P2';
      res.end(JSON.stringify({markdown:'## Findings\n\n**Study** ' + body.article.pmcid + ' [' + id + ']\n\n<img src=x onerror=alert(1)>'}));
    } else {
      const key = JSON.stringify(body);
      const duplicate = saves.has(key);
      saves.add(key);
      res.end(JSON.stringify({paperId:body.article.pmcid,duplicate}));
    }
  });
  return new Promise(resolve => server.listen(0,'127.0.0.1', () => resolve({
    received, setOffline(value) { offline = value; }, code:'BR1:' + server.address().port + ':' + token,
    close: () => new Promise(done => { server.close(done); server.closeAllConnections(); })
  })));
}

async function nativeTest(channel) {
  const backend = await startBackend();
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'pmc-real-panel-'));
  const ctx = await chromium.launchPersistentContext(profile, {channel, headless:true, acceptDownloads:true,
    ignoreDefaultArgs:['--disable-extensions'], args:['--enable-unsafe-extension-debugging']});
  try {
    // An article already open at installation or extension reload must update without refreshing the page.
    await ctx.route('https://pmc.ncbi.nlm.nih.gov/articles/**', route => {
      const match = route.request().url().match(/PMC\d+/);
      return route.fulfill({contentType:'text/html',body:fixture(match[0])});
    });
    const paper = await ctx.newPage();
    await paper.goto(base('PMC1234567'));
    const cdp = await ctx.browser().newBrowserCDPSession();
    const {id} = await cdp.send('Extensions.loadUnpacked', {path:extension});
    await preapproveOptionalHost(ctx, channel, id, 'http://127.0.0.1/*');
    const extensionUrl = 'chrome-extension://' + id + '/panel.html';
    const opener = ctx.pages()[0];
    await opener.goto(extensionUrl + '?test-opener');
    const win = await opener.evaluate(async () => (await chrome.windows.getCurrent()).id);
    // This gesture opens the actual browser sidebar, not an extension page in an ordinary tab.
    await opener.evaluate(id => chrome.sidePanel.open({windowId:id}), win);
    // Chromium exposes sidebars as extension views outside Playwright's normal tab collection.
    // Use the same-origin test opener to drive only the real sidebar document.
    await opener.waitForFunction(url => chrome.extension.getViews().some(w => w.location.href === url), extensionUrl);
    const behavior = await opener.evaluate(() => chrome.sidePanel.getPanelBehavior());
    assert.equal(behavior.openPanelOnActionClick, true);
    const run = (action,selector,value) => opener.evaluate(({url,action,selector,value}) => {
      const panel = chrome.extension.getViews().find(w => w.location.href === url);
      if (action === 'instance') return panel?.performance.timeOrigin;
      if (action === 'reload') { panel.location.reload(); return; }
      const element = panel?.document.querySelector(selector);
      if (action === 'text') return element?.textContent;
      if (action === 'style') return panel.getComputedStyle(element)[value];
      if (action === 'visible') return !!element?.getClientRects().length;
      if (action === 'count') return panel?.document.querySelectorAll(selector).length;
      if (action === 'click') { element.click(); return; }
      if (action === 'select') { element.value = value; element.dispatchEvent(new panel.Event('change', {bubbles:true})); }
      if (action === 'fill') { element.value = value; element.dispatchEvent(new panel.Event('input', {bubbles:true})); }
    },{url:extensionUrl,action,selector,value});
    const wait = async (fn,description) => {
      const start = Date.now();
      while (Date.now() - start < 10000) {
        if (await fn()) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw Error(description + ': ' + await run('text','body'));
    };
    const contains = (selector,text) => wait(async () => (await run('text',selector))?.includes(text),selector + ' contains ' + text);
    const click = selector => run('click',selector);
    const paperStyle = (page, selector) => page.locator(selector).evaluate(node => {
      const {fontSize, fontFamily} = getComputedStyle(node);
      return {fontSize, fontFamily};
    });
    await paper.bringToFront();
    await contains('#paper-title','PMC1234567');
    await run('select','#model-mode','desktop');
    await wait(() => run('visible','#pair-code'), 'desktop connection controls');
    await run('fill','#pair-code',backend.code);
    await click('#pair-form button[type=submit]');
    await wait(async () => !await run('visible','#connection'), 'connection saved');
    await click('#analyze');
    await contains('#answer .ref','P2');
    // This fixture also models a previously installed desktop which ignores reading_depth.
    assert.equal(backend.received[0].reading_depth,'quick');
    await contains('#analysis-status','通用的全文解读');
    await contains('#history option','全文解读');
    assert.equal(await run('count','#answer img'),0);
    assert.equal(await run('text','#answer h2'),'Findings');
    const originalParagraph = await paperStyle(paper, '#observed');
    const originalNavigation = await paperStyle(paper, 'nav');
    const originalPanelSize = await run('style','#answer p','fontSize');
    const originalPanelFamily = await run('style','#answer p','fontFamily');
    assert.equal(originalParagraph.fontSize, '17px');
    await click('#font-toggle');
    await wait(() => run('visible','#font-settings'), 'font settings open');
    await run('select','#panel-font-size','20');
    await run('select','#panel-font-family','serif');
    await wait(async () => await run('style','#answer p','fontSize') === '20px' &&
      /(?:^|,\s*)serif$/i.test(await run('style','#answer p','fontFamily')), 'sidebar answer in 20px serif');
    assert.ok(parseFloat(await run('style','#answer h2','fontSize')) > 20, 'Heading hierarchy preserved');
    assert.deepEqual(await paperStyle(paper, '#observed'), originalParagraph);
    await run('select','#article-font-family','mono');
    const waitForArticleFont = async (page, expectedSize) => wait(async () => {
      const style = await paperStyle(page, '#observed');
      return style.fontSize === expectedSize && /(?:^|,\s*)monospace$/i.test(style.fontFamily);
    }, 'article displayed in ' + expectedSize + ' monospace');
    await waitForArticleFont(paper, originalParagraph.fontSize);
    await run('select','#article-font-size','22');
    await waitForArticleFont(paper, '22px');
    assert.ok(parseFloat((await paperStyle(paper, '#results h2')).fontSize) > 22, 'Original section heading hierarchy preserved');
    assert.deepEqual(await paperStyle(paper, 'nav'), originalNavigation);
    assert.equal(await run('style','#answer p','fontSize'), '20px');
    await click('#font-toggle');
    await click('#answer .ref');
    await contains('#record-status','定位 P2');
    assert.equal(await paper.locator('#observed').evaluate(node => node.getAnimations()[0]?.id), 'bioreader-pmc-citation');
    await click('#selection-mode');
    await paper.locator('#observed').evaluate(node => {
      const range = new Range(); range.selectNodeContents(node);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    });
    await click('#read-selection');
    await contains('#selected-text','Original finding');
    await run('fill','#question','Which finding?');
    await click('#analyze');
    await wait(async () => await run('count','#history option') === 2,'selection result');
    assert.match(await run('text','#result-context'), /Which finding/);
    await click('#save');
    await contains('#record-status','已保存到 BioReader');
    await click('#save');
    await contains('#record-status','相同解读');
    // Consume the browser's download events and inspect the actual filesystem bytes.
    backend.setOffline(true);
    const downloaded = path.join(profile,'exported');
    await fs.mkdir(downloaded);
    await cdp.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloaded,eventsEnabled:true});
    const downloadEvent = new Promise((resolve,reject) => {
      const timer = setTimeout(() => reject(Error('Browser did not finish the download.')),10000);
      cdp.on('Browser.downloadProgress', progress => {
        if (progress.state === 'completed') { clearTimeout(timer); resolve(); }
      });
    });
    await click('#download');
    await downloadEvent;
    const [filename] = await fs.readdir(downloaded);
    assert.match(filename, /^PMC1234567-选段提问-.*\.md$/);
    const md = await fs.readFile(path.join(downloaded,filename),'utf8');
    assert.ok(md.includes('Which finding?') && md.includes('### P2') && md.includes('#observed'));
    // A new paper opened with the native sidebar closed must still pick up the saved article font.
    await opener.evaluate(id => chrome.sidePanel.close({windowId:id}), win);
    const secondPaper = await ctx.newPage();
    await secondPaper.goto(base('PMC7654321'));
    await waitForArticleFont(secondPaper, '22px');
    await opener.evaluate(id => chrome.sidePanel.open({windowId:id}), win);
    await paper.bringToFront();
    await contains('#answer .ref','P2');
    assert.equal(await run('style','#answer p','fontSize'), '20px');
    assert.match(await run('style','#answer p','fontFamily'), /(?:^|,\s*)serif$/i);
    await paper.goto(base('PMC7654321'));
    await contains('#paper-title','PMC7654321');
    assert.equal(await run('visible','#reading'), false);
    await paper.goto(base('PMC1234567'));
    await contains('#answer .ref','P2');
    assert.equal(await run('count','#history option'),2);
    const firstInstance = await run('instance');
    await run('reload');
    await wait(async () => (await run('instance')) > firstInstance, 'side panel reloaded');
    await contains('#answer .ref','P2');
    assert.equal(await run('count','#history option'),2);
    assert.equal(await run('visible','#connection'),false);
    await click('#font-toggle');
    await click('#font-reset');
    await wait(async () => await run('style','#answer p','fontSize') === originalPanelSize &&
      await run('style','#answer p','fontFamily') === originalPanelFamily, 'default sidebar font restored');
    for (const tab of [paper, secondPaper]) {
      await wait(async () => {
        const style = await paperStyle(tab, '#observed');
        return style.fontFamily === originalParagraph.fontFamily && style.fontSize === originalParagraph.fontSize;
      }, 'original article typography restored on every open tab');
    }
    assert.equal(backend.received.length,4);
    assert.equal(backend.received[1].selection.text,'Original finding from PMC1234567.');
    assert.equal(backend.received[2].article.pmcid,'PMC1234567');
    console.log(channel + ' ' + ctx.browser().version() + ' native sidebar, independent article/answer fonts, reset, closed-panel persistence, citations, selection, save and offline Markdown passed');
  } finally {
    await ctx.close();
    await backend.close();
    await fs.rm(profile, {recursive:true, force:true});
  }
}
(async () => { for (const channel of process.argv.slice(2).length ? process.argv.slice(2) : ['chrome','msedge']) await nativeTest(channel); })().catch(error => { console.error(error); process.exitCode = 1; });
