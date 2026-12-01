// Run with Playwright installed: node app/tests/browser_pmc_content.cjs chrome msedge
// PMC_SNAPSHOT_DIR may contain locally fetched PMC<id>.html for additional live-layout checks.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');

const script = ['article-source.js', 'pmc-content.js']
  .map(file => fs.readFileSync(path.join(__dirname, '../../browser-extension', file), 'utf8')).join('\n');
const articleUrl = 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/';
const fixture = `<!doctype html><meta name="citation_title" content="Example paper"><meta name="citation_pmid" content="2468">
<link rel="canonical" href="${articleUrl}"><article><header><p>Author tools</p></header>
<section class="body main-article-body"><section class="abstract" id="abs"><h2>Abstract</h2><p>Overview of observations.</p></section>
<section id="results"><h2>Results</h2><p id="first">First <em>finding</em> was recorded.</p>
<section id="sub"><h3>Follow-up</h3><p id="second">Second <b>finding</b> was checked.</p>
<figure id="fig-1"><h4>Figure 1.</h4><div class="p text-right font-secondary">Open in a new tab</div>
<figcaption><p>Read the <strong>blue</strong> line.</p><p>A repeated measure.</p></figcaption></figure>
<section class="tw" id="tab1"><h4>Table 1.</h4><div class="caption p">Measures</div><table>
<tr><th>Group</th><th>Value</th></tr><tr><td>North</td><td>12.3</td></tr></table></section></section></section>
<section><h2>References</h2><p>A cited study.</p></section><section class="associated-data"><p>Extra navigation.</p></section>
</section></article>`;

async function run(channel) {
  const browser = await chromium.launch({channel, headless: true});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.route('**/*', route => {
      if (route.request().isNavigationRequest() && route.request().resourceType() === 'document') {
        const id = /\/articles\/(PMC\d+)/.exec(route.request().url())?.[1];
        const file = process.env.PMC_SNAPSHOT_DIR && id && path.join(process.env.PMC_SNAPSHOT_DIR, id + '.html');
        const body = file && fs.existsSync(file)
          ? fs.readFileSync(file, 'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
          : fixture;
        return route.fulfill({contentType: 'text/html; charset=utf-8', body});
      }
      return route.abort();
    });
    const attach = async () => {
      await page.evaluate(() => {
        window.testListeners = [];
        window.chrome = window.chrome || {};
        window.chrome.runtime = {
          onMessage: {addListener: cb => window.testListeners.push(cb)},
          sendMessage: async () => {}
        };
      });
      await page.evaluate(script);
      await page.evaluate(script);
      assert.equal(await page.evaluate(() => window.testListeners.length), 1);
    };
    const send = msg => page.evaluate(message => new Promise(resolve => window.testListeners[0](message, {}, resolve)), msg);
    const read = () => send({type: 'pmc:read'});
    const jump = (pmcid, source) => send({type: 'pmc:jump', pmcid, ...source});

    await page.goto(articleUrl);
    await attach();
    const {ok, article} = await read();
    assert.equal(ok, true);
    assert.equal(article.title, 'Example paper');
    assert.equal(article.pmid, '2468');
    assert.deepEqual(article.paragraphs.map(p => p.text), [
      'Overview of observations.', 'First finding was recorded.', 'Second finding was checked.',
      'Read the blue line. A repeated measure.', 'Measures', 'Group Value', 'North 12.3'
    ]);
    assert.deepEqual(article.paragraphs[3], {
      id: 'P4', text: 'Read the blue line. A repeated measure.', section: 'Results › Follow-up › Figure 1.', anchor: 'fig-1'
    });
    await page.evaluate(() => {
      const range = document.createRange();
      range.setStart(document.querySelector('#first em').firstChild, 2);
      range.setEnd(document.querySelector('#second b').firstChild, 4);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
    assert.deepEqual((await read()).selection, {paragraphIds: ['P2', 'P3'], text: 'nding was recorded.\n\nSecond find'});
    // Earlier paragraph insertion changes the ordinal. Resolve with the saved textual evidence.
    const saved = article.paragraphs[2];
    await page.evaluate(() => {
      const insertion = document.createElement('p');
      insertion.textContent = 'An extra paragraph.';
      document.querySelector('#first').before(insertion);
    });
    assert.equal((await jump(article.pmcid, saved)).ok, true);
    assert.equal(await page.locator('#second').evaluate(node => node.getAnimations()[0]?.id), 'bioreader-pmc-citation');
    assert.equal((await jump('PMC9999999', saved)).ok, false);
    await page.evaluate(() => { document.querySelector('#second').textContent = 'Edited passage.'; });
    assert.equal((await jump(article.pmcid, saved)).ok, false);
    const duplicate = article.paragraphs[0];
    await page.evaluate(() => document.querySelector('#abs p').after(document.querySelector('#abs p').cloneNode(true)));
    assert.equal((await jump(article.pmcid, duplicate)).ok, false);
    await page.evaluate(() => document.querySelector('#results').remove());
    assert.equal((await read()).ok, false);
    await page.goto('https://pmc.ncbi.nlm.nih.gov/articles/PMC9999999/');
    await attach();
    assert.equal((await read()).ok, false); // A canonical ID mismatch cannot attach the wrong paper.

    if (process.env.PMC_SNAPSHOT_DIR) {
      for (const file of fs.readdirSync(process.env.PMC_SNAPSHOT_DIR).sort().filter(name => /^PMC\d+\.html$/.test(name))) {
        const pmcid = path.parse(file).name;
        await page.goto(`https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`);
        await attach();
        const result = await read();
        assert.equal(result.ok, true, result.error);
        const {paragraphs, title} = result.article;
        assert.ok(title && paragraphs.length > 10);
        assert.ok(!paragraphs.some(p => /^(Open in a new tab|Open in a new window)$/.test(p.text)));
        assert.ok(!paragraphs.some(p => /(?:^|› )References$/i.test(p.section)));
        const middle = paragraphs[Math.floor(paragraphs.length / 2)];
        assert.equal((await jump(pmcid, middle)).ok, true);
        console.log(channel, pmcid, paragraphs.length, 'paragraphs');
      }
    }
    console.log(channel, 'passed');
  } finally {
    await browser.close();
  }
}

(async () => {
  for (const channel of process.argv.slice(2).length ? process.argv.slice(2) : ['chrome', 'msedge']) await run(channel);
})().catch(err => { console.error(err); process.exitCode = 1; });
