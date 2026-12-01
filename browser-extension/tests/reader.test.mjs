import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {articleKeyForUrl, connectionFrom, fileListMarkdown, pmcidForUrl, markdownFile, sourceForArticle, sourceForUrl} from '../reader.mjs';

test('publisher identity preserves the canonical article and separates editions', () => {
  const plos = 'https://journals.plos.org/plosone/article';
  const nature = 'https://www.nature.com/articles/s41598-024-54977-y';
  const springer = 'https://link.springer.com/article/10.1038/s41598-024-54977-y';
  const plosDoi = '10.1371/journal.pone.0306439';
  const encoded = plos + '?utm_campaign=journal&id=' + encodeURIComponent(plosDoi) + '#results';
  assert.deepEqual(sourceForUrl(encoded), {key:'plos:' + plosDoi, doi:plosDoi, site:'PLOS', url:plos + '?id=' + plosDoi});
  const natureRecord = sourceForUrl(nature + '?utm_source=feed#Sec1');
  assert.equal(natureRecord.url, nature);
  assert.notEqual(natureRecord.key, sourceForUrl(springer).key);
  assert.equal(sourceForArticle({url:nature, doi:'10.1038/a-different-article'}), null);
  for (const address of [plos + '?id=' + plosDoi + '&id=10.1371/journal.pone.0000001', nature + '.pdf',
    nature + '/figures/1', springer + '/tables/2', 'https://www.nature.com/articles/latest',
    plos.replace('/article','/article/file') + '?id=' + plosDoi]) assert.equal(sourceForUrl(address), null);
  const mixed = sourceForUrl('https://link.springer.com/article/10.1007/BF01234567?tracking=1');
  assert.equal(mixed.doi, '10.1007/bf01234567');
  assert.equal(mixed.url, 'https://link.springer.com/article/10.1007/BF01234567');
});

test('export paper file links before a reading exists and keep publisher labels literal', () => {
  const article = {pmcid:'PMC123', title:'Files [study]', url:'https://pmc.ncbi.nlm.nih.gov/articles/PMC123/'};
  const url = article.url + 'bin/table(1).xlsx?part=1&version=2';
  const {filename, text} = fileListMarkdown(article, [{kind:'table', label:'Table [S1]\n(revised)', url}]);
  assert.equal(filename, 'PMC123-论文文件.md');
  assert.ok(text.includes('# Files \\[study\\]'));
  assert.ok(text.includes('[PMC 原文](<' + article.url + '>)'));
  assert.ok(text.includes('补充表格 · [Table \\[S1\\] (revised)](<' + url.replace('&', '&amp;') + '>)'));
});

test('restrict article and desktop locations', () => {
  assert.equal(pmcidForUrl('https://pmc.ncbi.nlm.nih.gov/articles/PMC123/#results'), 'PMC123');
  for (const address of ['http://pmc.ncbi.nlm.nih.gov/articles/PMC123', 'https://fake.example/articles/PMC123',
    'https://pmc.ncbi.nlm.nih.gov/articles/PMC123/pdf/paper.pdf', 'https://pmc.ncbi.nlm.nih.gov:8443/articles/PMC123']) {
    assert.equal(pmcidForUrl(address), '');
  }
  const token = 'f'.repeat(64);
  assert.deepEqual(connectionFrom('BR1:65000:' + token), {origin:'http://127.0.0.1:65000',token});
  for (const port of ['0', '-1', '65536', 'example.com']) assert.throws(() => connectionFrom('BR1:' + port + ':' + token));
  assert.throws(() => connectionFrom('BR1:665:' + token + '/leak'));
});

test('Frontiers full text is identified by its source and DOI; exports link back to that edition', () => {
  const doi = '10.3389/fimmu.2026.1981010';
  const url = 'https://www.frontiersin.org/journals/immunology/articles/' + doi + '/full';
  const article = {url: url + '/?tracking=1#old', doi, title:'Review', paragraphs:[{id:'P4',text:'Observed evidence.',anchor:'s2'}]};
  assert.equal(articleKeyForUrl(article.url), 'frontiers:' + doi);
  assert.equal(sourceForArticle({...article, doi:'10.3389/fimmu.2026.1981011'}), null);
  for (const other of [url.replace('/full','/abstract'), url.replace('10.3389','10.1234'),
    url.replace('www.', 'user@www.'), url.replace('.org/', '.org:8080/'), url.replace('www.frontiersin.org','example.org')]) {
    assert.equal(articleKeyForUrl(other), '');
  }
  const result = markdownFile({mode:'article', reading_depth:'quick', markdown:'Finding [P4].', created:0}, article);
  assert.ok(result.text.includes('[P4]: <' + url + '#s2:~:text=Observed%20evidence.>'));
  assert.match(result.filename, /^10\.3389_fimmu\.2026\.1981010-全文速读/);
  assert.ok(!result.text.includes('tracking='));
});

test('Markdown keeps the selected passage and only the cited paper paragraphs', () => {
  const article = {pmcid:'PMC123', title:'Original', doi:'10.1016/test', pmid:'101',
    paragraphs:[{id:'P1',section:'Examples',text:'first'}, {id:'P2',section:'Results',text:'measured <3 & >1',anchor:'fig 2'}]};
  const record = {mode:'selection', question:'Why?', selection:{text:'<sample>'},
    markdown:'A result [P2]. Again [P2]. Unknown [P9].', created:Date.UTC(2026, 0, 15)};
  const report = markdownFile(record, article);
  assert.match(report.filename, /^PMC123-选段提问-.*\.md$/);
  for (const item of ['Why?', '&lt;sample&gt;', 'DOI：10.1016/test', 'PMID：101', 'measured &lt;3 &amp; &gt;1', '#fig%202']) {
    assert.ok(report.text.includes(item), item);
  }
  assert.equal(report.text.match(/### P2/g).length, 1);
  assert.ok(report.text.includes('[P2]: <https://pmc.ncbi.nlm.nih.gov/articles/PMC123/#fig%202:~:text='));
  assert.doesNotMatch(report.text, /### P1|### P9/);
});

test('the portable safe Markdown renderer is identical to BioReader desktop', async () => {
  for (const [name, source] of [['marked.min.js','vendor/marked.min.js'], ['safe-markdown.js','safe-markdown.js'], ['LICENSE-marked.md','vendor/LICENSE-marked.md']]) {
    const copy = await readFile(new URL('../vendor/' + name, import.meta.url));
    const desktop = await readFile(new URL('../../app/frontend/' + source, import.meta.url));
    assert.deepEqual(copy, desktop, name);
  }
});

test('article Markdown identifies the saved reading depth and preserves the legacy label', () => {
  const article = {pmcid:'PMC123', title:'Original', paragraphs:[{id:'P1',text:'Supporting result.'}]};
  for (const [reading_depth, label] of [['quick','全文速读'], ['deep','全文精读'], [undefined,'全文解读']]) {
    const record = {mode:'article', reading_depth, markdown:'研究结果 [P1]。', created:Date.UTC(2026, 0, 15)};
    const {text, filename} = markdownFile(record, article);
    assert.ok(filename.startsWith('PMC123-' + label + '-'));
    assert.ok(text.includes('## ' + label + '\n'));
    assert.ok(text.includes('[P1]: <https://pmc.ncbi.nlm.nih.gov/articles/PMC123/'));
  }
});
