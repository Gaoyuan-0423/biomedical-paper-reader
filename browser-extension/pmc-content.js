(() => {
  'use strict';

  // The extension can be installed or re-opened while an article is already open.
  if (globalThis.__bioReaderPmcInstalled) return;
  globalThis.__bioReaderPmcInstalled = true;

  const sourceBlocks = 'p, figcaption, li, dt, dd, tr, blockquote, div.p, div.caption';
  const excluded = [
    'header', 'footer', 'nav', 'aside', 'dialog', '[role="navigation"]', '[hidden]',
    '[aria-hidden="true"]', '.ref-list', '[role="doc-bibliography"]', '.kwd-group',
    '.associated-data', '.contrib-info', '.ameta', '.d-panel', '.front-matter',
    '.img-box', '.text-right.font-secondary', '.license', '.article-actions'
  ].join(',');
  const headingSelector = ':scope > :is(h1,h2,h3,h4,h5,h6)';
  const {sourceForUrl} = globalThis.BioReaderArticleSources;
  const frontiers = location.origin === 'https://www.frontiersin.org';
  const plos = location.hostname === 'journals.plos.org';
  const springerNature = ['www.nature.com', 'link.springer.com'].includes(location.hostname);
  const journal = plos || springerNature;
  const headings = 'h1,h2,h3,h4,h5,h6';
  const frontiersExtras = '.ArticleFigure__header,.ArticleTable__header,.References,.Summary';
  const nonBodyHeading = /^(?:references|bibliography|literature cited|acknowledg(?:e)?ments?|associated data|contributor information)\s*[.:]?$/i;
  const normalize = text => (text || '').replace(/\s+/g, ' ').trim();
  let rememberedRange = null;
  let selectionTimer;
  let highlight = null;

  function articleKeyForUrl(value) {
    return sourceForUrl(value)?.key || '';
  }

  function meta(name) {
    return normalize(document.querySelector(`meta[name="${name}"]`)?.content);
  }

  function mainBody() {
    if (plos) return document.querySelector('#artText');
    if (springerNature) return document.querySelector('article .c-article-body');
    if (frontiers) return document.querySelector('main .ArticleContent');
    const article = document.querySelector('main article, article');
    return article?.querySelector('.main-article-body, .article-body, .body') || article;
  }

  function publicFileUrl(raw, base) {
    if (!raw || raw.trim().startsWith('#')) return null;
    let url;
    try { url = new URL(raw, base); } catch { return null; }
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const hosts = frontiers
      ? /^(?:www\.frontiersin\.org|public-pages-files(?:-\d{4})?\.frontiersin\.org|(?:frontiersin|frontiers|ndownloader)\.figshare\.com|figshare\.com)$/
      : /^(?:pmc\.ncbi\.nlm\.nih\.gov|cdn\.ncbi\.nlm\.nih\.gov)$/;
    if (!hosts.test(url.hostname)) return null;
    // Material lists can be exported. Keep stable links, never session-bearing download URLs.
    for (const [key, value] of url.searchParams) {
      if (!/^(?:download|version)$/i.test(key) || !/^(?:\d+|true|false)?$/i.test(value)) return null;
    }
    url.hash = '';
    return url;
  }

  function isPaperPdf(url, article) {
    if (!url) return false;
    if (!frontiers) return url.origin === location.origin && url.pathname.startsWith('/articles/' + article.pmcid + '/pdf/') && /\.pdf$/i.test(url.pathname);
    return url.origin === location.origin && url.pathname.toLowerCase().endsWith('/articles/' + article.doi + '/pdf');
  }

  const review = /(?:(?:^|[^a-z])peer[\s_-]*review(?:[^a-z]|$)|reviewer[\s_-]*(?:report|comment)|author[\s_-]*(?:rebuttal|response)|response[\s_-]*to[\s_-]*reviewers?|decision[\s_-]*letter)/i;
  const tabular = /(?:^|[^a-z])tables?[\s_.-]*s?\d+|(?:supplementary|\bs\d+)[\s_.-]+tables?\b/i;

  function journalResources(article, body) {
    const files = new Map();
    const candidates = [document.querySelector('meta[name="citation_pdf_url"]'),
      ...document.querySelectorAll('a#downloadPdf,a[data-track-action="download pdf"]'),
      ...body.querySelectorAll(plos ? '.siTitle a[href], a[href*="article/file?"]' :
        'section[data-title] a[href*="/esm/"],section[data-title] a[href*="MediaObjects/"]')];
    for (const node of candidates) {
      const raw = node?.content || node?.getAttribute('href');
      if (!raw || node.closest('figure,.figure,table,.references,.c-article-references')) continue;
      let url, path;
      try {
        url = new URL(raw, article.url);
        path = decodeURIComponent(url.pathname);
      } catch { continue; }
      if (url.protocol !== 'https:' || url.username || url.password || url.port) continue;
      let fulltext;
      if (plos) {
        const params = url.searchParams;
        if (url.origin !== location.origin || url.pathname !== new URL(article.url).pathname + '/file' ||
            [...params].length !== 2 || !params.has('id') || !params.has('type')) continue;
        const id = params.get('id').toLowerCase();
        fulltext = params.get('type') === 'printable' && id === article.doi;
        if (!fulltext && !(params.get('type') === 'supplementary' && id.startsWith(article.doi + '.') &&
            /^[a-z]\d+$/i.test(id.slice(article.doi.length + 1)))) continue;
      } else {
        if (url.search) continue;
        const articlePath = new URL(article.url).pathname;
        fulltext = url.origin === location.origin && path.toLowerCase() === (location.hostname === 'www.nature.com'
          ? articlePath + '.pdf' : '/content/pdf/' + article.doi + '.pdf').toLowerCase();
        if (!fulltext && !([location.hostname, 'static-content.springer.com', 'static-content.springer-cdn.net', 'media.springernature.com'].includes(url.hostname) &&
            path.toLowerCase().includes('/esm/art:' + article.doi.toLowerCase() + '/mediaobjects/'))) continue;
      }
      url.hash = '';
      const label = fulltext ? '正文 PDF' : normalize(node.closest('.siTitle')?.textContent || node.textContent) || path.split('/').pop();
      const kind = fulltext ? 'fulltext' : review.test(label) ? 'review' :
        tabular.test(label) || /\.(xlsx?|csv|tsv)$/i.test(path) ? 'table' : 'supplement';
      const key = plos ? url.searchParams.get('id') : url.href;
      if (!files.has(key)) files.set(key, {kind, label: label.slice(0, 160), url: url.href});
    }
    return [...files.values()];
  }

  function paperResources(article, body) {
    if (journal) return journalResources(article, body);
    const resources = new Map();
    const addPdf = url => resources.set(url.href, {kind: 'fulltext', label: '正文 PDF', url: url.href});
    const primary = publicFileUrl(meta('citation_pdf_url'), article.url);
    if (isPaperPdf(primary, article)) {
      addPdf(primary);
    } else {
      for (const link of document.querySelectorAll('a[href^="pdf/"],a[href*="/pdf/"],a[href$="/pdf"]')) {
        const url = publicFileUrl(link.getAttribute('href'), article.url);
        if (isPaperPdf(url, article)) { addPdf(url); break; }
      }
    }

    // PMC duplicates files in Associated Data. Use the resolved URL as the identity,
    // since two separate attachments may have exactly the same visible label.
    const root = frontiers ? body.closest('main') : body.closest('article');
    const rejected = 'nav,footer,.ref-list,.References,#references,[role="doc-bibliography"],figure,.img-box,.ArticleFigure,.ArticleTable,table';
    const attachmentBox = '.sm,.supplementary-material,.supplementary-materials,.SupplementaryMaterial,.Statement__Supplementarymaterial,#supplementary-material';
    const supplement = /(?:supplement(?:ary|al|ing)?|supporting\s+(?:information|data|file)|additional\s+(?:data\s+)?file)/i;
    for (const link of (root || body).querySelectorAll('a[href]')) {
      if (link.closest(rejected)) continue;
      const url = publicFileUrl(link.getAttribute('href'), article.url);
      if (!url || resources.has(url.href)) continue;
      const path = url.pathname;
      const pmcBin = /^\/articles\/(?:instance\/|PMC)(\d+)\/bin\//i.exec(path);
      if (pmcBin && (frontiers || 'PMC' + pmcBin[1] !== article.pmcid)) continue;
      const file = path.split('/').findLast(part => /\.(?:pdf|docx?|xls[xmb]?|csv|tsv|txt|pptx?|rtf|zip|gz|rar|7z|ods|jpe?g|png|tiff?|eps|mp[34]|mov|avi|wav|fasta|xml)$/i.test(part));
      const figshareFile = frontiers && url.hostname.endsWith('figshare.com') && /\/(?:ndownloader\/)?files\/\d+\/?$/.test(path);
      if (!file && !figshareFile) continue;
      const box = link.closest(attachmentBox);
      const section = link.closest('section');
      const header = normalize(section?.querySelector(headingSelector)?.textContent);
      const heading = normalize(box?.querySelector(':scope > .label,:scope > .caption.p > :first-child')?.textContent);
      const text = normalize(link.textContent) || normalize(link.getAttribute('aria-label') || link.title);
      const submitted = box?.querySelector(':scope > .caption.p > p > em')?.textContent;
      const submittedName = /\.[a-z0-9]{2,5}$/i.test(submitted || '') ? normalize(submitted) : '';
      const generic = /^(?:click here(?: for additional data file)?|(?:download|view|open)(?: (?:file|pdf))?)\.?$/i;
      const label = !text || generic.test(text) ? submittedName || heading || file || header : text;
      const evidence = [heading, submittedName, text, file].join(' ');
      const reviewSection = link.closest('article.sub-article')?.querySelector('.front-matter h1');
      const isReview = review.test(evidence) || review.test(header) || review.test(normalize(reviewSection?.textContent));
      if (!isReview && !box && !supplement.test(evidence) && !supplement.test(header)) continue;
      const isTable = /\.(?:xls[xmb]?|csv|tsv|ods)$/i.test(file || '') || tabular.test(evidence);
      const kind = isReview ? 'review' : isTable ? 'table' : 'supplement';
      resources.set(url.href, {kind, label: (label || '补充材料').slice(0, 160), url: url.href});
    }
    return [...resources.values()];
  }

  // Use the same text normalization for stored paragraphs and range fragments.
  // Keeping inline text together preserves subscripts, gene names and punctuation.
  function readableText(range) {
    const copy = range.cloneContents();
    copy.querySelectorAll('script,style,button,[hidden],[aria-hidden="true"],.usa-sr-only').forEach(node => node.remove());
    copy.querySelectorAll('br').forEach(node => node.replaceWith(' '));
    copy.querySelectorAll('td,th,p,li').forEach(node => node.append(' '));
    return normalize(copy.textContent);
  }

  function inBodySections(element, body) {
    const headings = [];
    for (let node = element; node && node !== body; node = node.parentElement) {
      if (!node.matches('section,figure,table')) continue;
      const title = normalize(node.querySelector(headingSelector)?.textContent);
      if (nonBodyHeading.test(title)) return null;
      if (title) headings.push(title);
      else if (node.classList.contains('abstract')) headings.push('Abstract');
    }
    return headings.reverse().join(' › ') || '正文';
  }

  function ownBlock(element) {
    if (element.closest(excluded)) return false;
    // Captions and table rows are single evidence units, including their inner paragraphs.
    if (element.parentElement?.closest('figcaption,tr')) return false;
    if (element.matches('figcaption,tr')) return true;
    // JATS often uses nested wrappers for lists, tables, figures and paragraphs.
    return !element.querySelector(sourceBlocks) && !element.querySelector('table,figure');
  }

  const journalExtras = '.figure-inline-download,.caption_object,.caption_target,.ref-tooltip,.articleinfo,' +
    '.c-article-recommendations,.c-article-references,.c-article-access-provider,.u-hide-print,.visually-hidden';
  const ancillarySection = /^(?:supporting information|supplementary (?:information|material[s]?)|acknowledg(?:e)?ments?|references|bibliography|author contributions|funding)$/i;
  const noFullText = '当前页面仅有摘要、订阅预览或缺少可读正文。请先在期刊官网打开可见的 HTML 全文。';

  // Read rendered text directly so CSS-hidden material or tooltips inside a visible
  // paragraph cannot enter model inputs or saved selections.
  function journalText(range) {
    const parts = [];
    function visit(node) {
      if (!range.intersectsNode(node)) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const start = node === range.startContainer ? range.startOffset : 0;
        const end = node === range.endContainer ? range.endOffset : node.length;
        parts.push(node.data.slice(start, end));
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || node.matches(excluded + ',' + journalExtras + ',script,style,button')) return;
      // display:contents has no box, but its children may still be visible.
      if (getComputedStyle(node).display !== 'contents' &&
          !node.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})) return;
      for (const child of node.childNodes) visit(child);
      if (node.matches('br,td,th,p,li')) parts.push(' ');
    }
    const root = range.commonAncestorContainer;
    if (root.nodeType === Node.TEXT_NODE && (root.parentElement.closest(excluded + ',' + journalExtras) ||
        !root.parentElement.checkVisibility({checkOpacity: true, checkVisibilityCSS: true}))) return '';
    visit(root);
    return normalize(parts.join(''));
  }

  function collectJournal(info, title, body) {
    const preview = body?.querySelector('.c-article-access-provider__text');
    if (!body || (preview?.checkVisibility() && /preview of subscription content/i.test(preview.textContent))) {
      throw new Error(noFullText);
    }
    const regions = body.querySelectorAll(plos ? ':scope > .abstract, :scope > .section' :
      ':scope > section[data-title="Abstract" i], :scope > .main-content');
    const entries = [];
    const range = document.createRange();
    let hasBodyParagraph = false;
    for (const region of regions) {
      const regionTitle = normalize(region.querySelector(headingSelector)?.textContent);
      if (ancillarySection.test(regionTitle)) continue;
      const abstract = region.matches('.abstract,[data-title="Abstract" i]');
      const outline = [];
      let skipLevel = 0;
      for (const node of region.querySelectorAll(headings + ',' + sourceBlocks + ',.figcaption')) {
        if (node.closest(excluded + ',' + journalExtras) || !node.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})) continue;
        if (node.matches(headings)) {
          if (node.closest('figure,.figure,table,.table-wrap')) continue;
          const level = Number(node.tagName[1]);
          if (skipLevel && level > skipLevel) continue;
          const heading = normalize(node.textContent);
          skipLevel = ancillarySection.test(heading) ? level : 0;
          outline.length = level - 1;
          outline.push(heading);
          continue;
        }
        if (skipLevel || node.parentElement?.closest('.figcaption')) continue;
        if (!node.matches('.figcaption') && !ownBlock(node)) continue;
        range.selectNodeContents(node);
        const text = journalText(range);
        if (!text) continue;
        const section = outline.filter(Boolean).join(' › ') || (abstract ? 'Abstract' : '正文');
        const source = {id: 'P' + (entries.length + 1), text, section};
        const previous = node.previousElementSibling;
        const anchor = (plos && previous?.matches('a.link-target[id]') ? previous : node.closest('[id]'));
        if (anchor?.id && anchor !== body && body.contains(anchor) && document.getElementById(anchor.id) === anchor) source.anchor = anchor.id;
        if (!abstract && node.matches('p,div.p,li,blockquote') && !node.closest('figure,.figure,table')) hasBodyParagraph = true;
        entries.push({node, source});
      }
    }
    if (!hasBodyParagraph) throw new Error(noFullText);
    return {article: {title, doi: info.doi, url: info.url, paragraphs: entries.map(entry => entry.source)}, entries, body};
  }

  function collect() {
    const key = articleKeyForUrl(location.href);
    const canonical = document.querySelector('link[rel="canonical"]')?.href;
    if (!key || (canonical && articleKeyForUrl(canonical) !== key)) {
      throw new Error('全文页的文章标识与当前地址不符。');
    }
    const doi = meta('citation_doi').trim();
    const info = sourceForUrl(location.href);
    if ((journal && !doi) || (info.doi && doi && info.doi.toLowerCase() !== doi.toLowerCase())) {
      throw new Error('官网题录 DOI 与全文地址不符，请重新打开论文。');
    }
    const body = mainBody();
    const title = meta('citation_title') || normalize(document.querySelector(frontiers ? 'main h1' : 'article h1')?.textContent);
    if (journal && title) return collectJournal(info, title, body);
    if (!title || !body) throw new Error('尚未找到论文正文，请在全文加载后重试。');

    const entries = [];
    const range = document.createRange();
    let hasBodyParagraph = false;
    const outline = [];
    // Frontiers lays h2/h3/h4 and their paragraphs next to one another. PMC
    // instead nests sections and their headings around the corresponding text.
    const selector = frontiers ? headings + ',' + sourceBlocks : sourceBlocks;
    for (const node of body.querySelectorAll(selector)) {
      if (frontiers && node.closest(frontiersExtras)) continue;
      if (frontiers && node.matches(headings)) {
        if (node.closest(excluded + ',.ArticleFigure,.ArticleTable')) continue;
        const title = normalize(node.textContent);
        const level = Number(node.tagName.slice(1));
        if (level <= 2 && /^(?:statements|references|bibliography|literature cited)\s*[.:]?$/i.test(title)) break;
        outline.length = level - 1;
        outline.push(title);
        continue;
      }
      if (!ownBlock(node)) continue;
      let section;
      if (frontiers) {
        const visual = node.closest('.ArticleFigure,.ArticleTable');
        const label = normalize(visual?.querySelector('.ArticleFigure__title,.ArticleTable__title')?.textContent);
        section = [...outline, label].filter(Boolean).join(' › ') || '正文';
      } else {
        section = inBodySections(node, body);
        if (!section) continue;
      }
      range.selectNodeContents(node);
      const text = readableText(range);
      if (!text) continue;
      if (!node.closest('.abstract,[role="doc-abstract"]') && !/^abstract(?:\s*›|$)/i.test(section)) hasBodyParagraph = true;
      const source = {id: `P${entries.length + 1}`, text, section};
      const anchor = node.closest('[id]')?.id;
      if (anchor && body.contains(document.getElementById(anchor))) source.anchor = anchor;
      entries.push({node, source});
    }
    if (!hasBodyParagraph) throw new Error('此页没有可读取的全文段落，可能只有摘要或扫描件。');
    const article = {title, paragraphs: entries.map(entry => entry.source)};
    if (frontiers) {
      const url = new URL(canonical || location.href);
      article.url = url.origin + url.pathname.replace(/\/$/, '');
      article.doi = key.slice('frontiers:'.length);
    } else {
      article.pmcid = key;
      article.url = 'https://pmc.ncbi.nlm.nih.gov/articles/' + key + '/';
      if (doi) article.doi = doi;
    }
    const pmid = meta('citation_pmid');
    if (pmid) article.pmid = pmid;
    return {article, entries, body};
  }

  function currentRange() {
    const selection = window.getSelection();
    if (selection?.rangeCount && !selection.isCollapsed) return selection.getRangeAt(0);
    return document.hasFocus() ? null : rememberedRange;
  }

  function readSelection(entries, body) {
    const selected = currentRange();
    if (!selected || selected.collapsed || !body.contains(selected.startContainer) || !body.contains(selected.endContainer)) return null;
    const pieces = [], paragraphIds = [];
    for (const {node, source} of entries) {
      if (!selected.intersectsNode(node)) continue;
      const clipped = document.createRange();
      clipped.selectNodeContents(node);
      if (selected.compareBoundaryPoints(Range.START_TO_START, clipped) > 0) {
        clipped.setStart(selected.startContainer, selected.startOffset);
      }
      if (selected.compareBoundaryPoints(Range.END_TO_END, clipped) < 0) {
        clipped.setEnd(selected.endContainer, selected.endOffset);
      }
      const text = journal ? journalText(clipped) : readableText(clipped);
      if (text) {
        pieces.push(text);
        paragraphIds.push(source.id);
      }
    }
    return pieces.length ? {text: pieces.join('\n\n'), paragraphIds} : null;
  }

  function jump(message, entries, article) {
    if (articleKeyForUrl(article.url) !== (message.articleKey || message.pmcid)) throw new Error('此条引文属于另一篇论文或另一来源的全文页。');
    if (!/^P[1-9]\d*$/.test(message.id) || !message.text) throw new Error('这条引文缺少原文快照。');
    const matches = entries.filter(({source}) => source.text === message.text &&
      (!message.section || source.section === message.section) && (!message.anchor || source.anchor === message.anchor));
    if (matches.length !== 1) throw new Error('当前页面无法唯一匹配保存的原段落，请重新读取原文。');
    // The saved text can still be identified if the publisher has inserted earlier paragraphs.
    const node = matches[0].node;
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (parent.tagName === 'DETAILS') parent.open = true;
    }
    node.scrollIntoView({block: 'center', behavior: 'instant'});
    highlight?.cancel();
    highlight = node.animate(
      [{backgroundColor: '#ffe18a', outline: '2px solid #996b13'}, {backgroundColor: '#fff0b9', outline: '2px solid #996b13'}],
      {duration: 3200}
    );
    highlight.id = 'bioreader-pmc-citation';
  }

  document.addEventListener('selectionchange', () => {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(() => {
      const selection = window.getSelection();
      const body = mainBody();
      const previous = rememberedRange;
      if (selection?.rangeCount && !selection.isCollapsed && body?.contains(selection.anchorNode) && body.contains(selection.focusNode)) {
        rememberedRange = selection.getRangeAt(0).cloneRange();
      } else if (document.hasFocus()) {
        rememberedRange = null;
      }
      if (previous || rememberedRange) {
        // A side panel need not be open while a reader selects text.
        try { chrome.runtime.sendMessage({type: 'pmc:selectionChanged'}).catch(() => {}); } catch { /* extension reloaded */ }
      }
    }, 120);
  });

  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message?.type !== 'pmc:read' && message?.type !== 'pmc:jump') return;
    try {
      const {article, entries, body} = collect();
      if (message.type === 'pmc:jump') {
        jump(message, entries, article);
        respond({ok: true});
      } else {
        const data = {ok: true, article, selection: readSelection(entries, body)};
        if (message.includeResources !== false) data.resources = paperResources(article, body);
        respond(data);
      }
    } catch (error) {
      respond({ok: false, error: error.message || '读取论文失败。'});
    }
  });
})();
