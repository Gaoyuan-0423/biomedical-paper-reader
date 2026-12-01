// Run with Playwright and an installed browser: node browser-extension/tests/publisher-visible-text.cjs [msedge|chrome]
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');

async function run() {
  const browser = await chromium.launch({channel: process.argv[2] || 'msedge'});
  try {
    const page = await browser.newPage();
    const url = 'https://link.springer.com/article/10.1007/BF12345678';
    const doi = url.split('/article/')[1];
    const body = `<meta name="citation_title" content="Visibility regression">
      <meta name="citation_doi" content="${doi}">
      <meta name="citation_pdf_url" content="https://link.springer.com/content/pdf/${doi}.pdf">
      <link rel="canonical" href="${url}">
      <style>.concealed {display:none}</style>
      <article><div class="c-article-body">
        <section data-title="Abstract"><h2>Abstract</h2><p>Public abstract.</p></section>
        <div class="c-article-access-provider"><p class="c-article-access-provider__text">This is a preview of subscription content.</p></div>
        <div class="main-content"><section data-title="Methods"><h2 id="methods">Methods</h2>
          <p class="concealed">Hidden paragraph.</p>
          <p id="visible">Visible <span class="concealed">private data </span><span aria-hidden="true">tooltip </span>methods.</p>
          <figure><figcaption>Figure 1. Example.</figcaption><a href="https://static-content.springer.com/esm/art%3A10.1007%2FBF12345678/MediaObjects/figure.png">View image</a></figure>
        </section></div>
        <section data-title="References"><h2>References</h2><p>Unrelated reference.</p></section>
      </div></article>`;
    await page.route(url, route => route.fulfill({contentType: 'text/html', body}));
    await page.goto(url);
    await page.evaluate(() => {
      window.chrome.runtime = {onMessage: {addListener(fn) { window.inspectPaper = fn; }}, sendMessage: async () => {}};
    });
    for (const script of ['article-source.js', 'pmc-content.js']) {
      await page.addScriptTag({path: path.join(__dirname, '..', script)});
    }
    const read = () => page.evaluate(() => new Promise(resolve => window.inspectPaper({type:'pmc:read'}, {}, resolve)));
    const preview = await read();
    assert.equal(preview.ok, false);
    assert.match(preview.error, /摘要|订阅/);

    await page.locator('.c-article-access-provider').evaluate(node => node.remove());
    await page.locator('#visible').evaluate(node => {
      const selection = getSelection();
      const range = document.createRange();
      range.selectNodeContents(node);
      selection.removeAllRanges();
      selection.addRange(range);
    });
    const result = await read();
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.article.paragraphs.map(p => p.text), ['Public abstract.', 'Visible methods.', 'Figure 1. Example.']);
    assert.equal(result.selection.text, 'Visible methods.');
    assert.deepEqual(result.selection.paragraphIds, ['P2']);
    assert.deepEqual(result.resources.map(file => [file.kind, file.url]),
      [['fulltext', 'https://link.springer.com/content/pdf/' + doi + '.pdf']]);

    await page.locator('.main-content').evaluate(node => node.hidden = true);
    assert.equal((await read()).ok, false, 'abstract with hidden body');
    await page.locator('meta[name="citation_doi"]').evaluate(node => node.content = '10.1186/s12345-024-99999-x');
    assert.match((await read()).error, /DOI/);
    console.log('Subscription preview, abstract-only, DOI identity, visible paragraphs, selections and figure filtering passed.');
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
