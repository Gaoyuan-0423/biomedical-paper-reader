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
  const nonBodyHeading = /^(?:references|bibliography|literature cited|acknowledg(?:e)?ments?|associated data|contributor information)\s*[.:]?$/i;
  const normalize = text => (text || '').replace(/\s+/g, ' ').trim();
  let rememberedRange = null;
  let selectionTimer;
  let highlight = null;

  function pmcidFrom(url) {
    try {
      const parsed = new URL(url);
      return parsed.origin === 'https://pmc.ncbi.nlm.nih.gov'
        ? /^\/articles\/(PMC[1-9]\d*)\/?$/i.exec(parsed.pathname)?.[1].toUpperCase()
        : null;
    } catch { return null; }
  }

  function meta(name) {
    return normalize(document.querySelector(`meta[name="${name}"]`)?.content);
  }

  function mainBody() {
    const article = document.querySelector('main article, article');
    return article?.querySelector('.main-article-body, .article-body, .body') || article;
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

  function collect() {
    const pmcid = pmcidFrom(location.href);
    const canonical = document.querySelector('link[rel="canonical"]')?.href;
    if (!pmcid || (canonical && pmcidFrom(canonical) !== pmcid)) {
      throw new Error('请打开 PMC 全文页，并确认当前论文与地址一致。');
    }
    const body = mainBody();
    const title = meta('citation_title') || normalize(document.querySelector('article h1')?.textContent);
    if (!title || !body) throw new Error('尚未找到 PMC 论文正文，请在全文加载后重试。');

    const entries = [];
    const range = document.createRange();
    let hasBodyParagraph = false;
    for (const node of body.querySelectorAll(sourceBlocks)) {
      if (!ownBlock(node)) continue;
      const section = inBodySections(node, body);
      if (!section) continue;
      range.selectNodeContents(node);
      const text = readableText(range);
      if (!text) continue;
      if (!node.closest('.abstract,[role="doc-abstract"]') && !/^abstract(?:\s*›|$)/i.test(section)) hasBodyParagraph = true;
      const source = {id: `P${entries.length + 1}`, text, section};
      const anchor = node.closest('[id]')?.id;
      if (anchor && body.contains(document.getElementById(anchor))) source.anchor = anchor;
      entries.push({node, source});
    }
    if (!hasBodyParagraph) throw new Error('此页没有可读取的 PMC 全文段落，可能只有摘要或扫描件。');
    const article = {
      pmcid, title, url: `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`,
      paragraphs: entries.map(entry => entry.source)
    };
    const doi = meta('citation_doi'), pmid = meta('citation_pmid');
    if (doi) article.doi = doi;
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
      const text = readableText(clipped);
      if (text) {
        pieces.push(text);
        paragraphIds.push(source.id);
      }
    }
    return pieces.length ? {text: pieces.join('\n\n'), paragraphIds} : null;
  }

  function jump(message, entries, article) {
    if (article.pmcid !== message.pmcid) throw new Error('此条引文属于另一篇 PMC 论文。');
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
        respond({ok: true, article, selection: readSelection(entries, body)});
      }
    } catch (error) {
      respond({ok: false, error: error.message || '读取 PMC 论文失败。'});
    }
  });
})();
