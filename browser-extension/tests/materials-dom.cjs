// Run with Playwright: node browser-extension/tests/materials-dom.cjs [msedge|chrome]
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');

async function run() {
  const browser = await chromium.launch({channel: process.argv[2] || 'msedge'});
  try {
    const url = 'https://pmc.ncbi.nlm.nih.gov/articles/PMC12345/';
    const bin = '/articles/instance/12345/bin/';
    const origin = new URL(url).origin;
    const html = `<meta name="citation_title" content="Fixture">
      <meta name="citation_pdf_url" content="https://pmc.ncbi.nlm.nih.gov/articles/PMC22222/pdf/other.pdf">
      <a href="pdf/main.pdf">Download PDF</a>
      <main><article><h1>Fixture</h1><section class="main-article-body"><p>Readable paragraph.</p>
        <section class="supplementary-materials"><h2>Supplementary materials</h2>
          <a href="${bin}one/shared.pdf">Supporting information</a>
          <a href="${bin}two/shared.pdf">Supporting information</a>
          <a href="${bin}one/shared.pdf#page=2">Same file, another view</a>
          <a href="${bin}results.docx">S1 Table. Results</a>
          <a href="${bin}">Download</a>
          <a href="#">Supplementary Table 2</a>
          <a href="javascript:void(0)">Supplementary Table 3</a>
          <a href="http://127.0.0.1/x.pdf">Supplement</a>
          <a href="https://user:pass@pmc.ncbi.nlm.nih.gov/x.pdf">Supplement</a>
          <a href="${bin}private.pdf?token=secret">Supplement</a>
          <a href="/articles/instance/99999/bin/wrong.pdf">Supplement</a>
        </section>
        <figure><a href="${bin}s1-image.png">Supplementary Figure 1</a></figure>
        <a href="${bin}main-figure.png">View full-size Figure 1</a>
        <section class="ref-list"><a href="${bin}cited.pdf">Peer review history</a></section>
        <a href="/about/peer-review">Peer review</a>
      </section><article class="sub-article"><section class="front-matter"><h1>Decision Letter 0</h1></section>
        <section><a href="${bin}letter.pdf">Editorial decision</a></section>
      </article></article></main>`;
    const page = await browser.newPage();
    await page.route(url, route => route.fulfill({contentType: 'text/html', body: html}));
    await page.goto(url);
    await page.evaluate(() => {
      window.chrome.runtime = {onMessage: {addListener(fn) { window.readMaterials = fn; }}};
    });
    for (const file of ['article-source.js', 'pmc-content.js']) await page.addScriptTag({path: path.join(__dirname, '..', file)});
    const read = includeResources => page.evaluate(include => new Promise(resolve => {
      window.readMaterials({type: 'pmc:read', includeResources: include}, {}, resolve);
    }), includeResources);
    const result = await read(true);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.resources.map(item => [item.kind, item.url]), [
      ['fulltext', url + 'pdf/main.pdf'], ['supplement', origin + bin + 'one/shared.pdf'],
      ['supplement', origin + bin + 'two/shared.pdf'], ['table', origin + bin + 'results.docx'],
      ['review', origin + bin + 'letter.pdf']
    ]);
    assert.ok(!Object.hasOwn(result.article, 'resources'));
    assert.ok(!Object.hasOwn(await read(false), 'resources'));
    console.log('Material categories, paper identity, duplicate labels, filtered links and optional scan passed.');
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
