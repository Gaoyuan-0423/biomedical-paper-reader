(function (global) {
  'use strict';
  const ui = global.BioI18n;
  const get = id => document.getElementById(id);
  let displayed = null, activePaper = null, paired = false, revision = '', checking = false;

  function el(tag, text) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  }

  function readingSource(record) {
    const frontiers = /^https:\/\/www\.frontiersin\.org\/journals\/[a-z0-9-]+\/articles\/(10\.3389\/[a-z0-9-]+\.\d{4}\.\d{1,12})\/full\/?$/.exec(record.url);
    if (frontiers && frontiers[1] === record.doi) return {site: 'Frontiers', url: record.url};
    if (/^PMC[1-9]\d*$/.test(record.pmcid)) {
      return {site: 'PMC', url: 'https://pmc.ncbi.nlm.nih.gov/articles/' + record.pmcid + '/'};
    }
    return null;
  }

  function sourceLink(page, paragraph) {
    const link = el('a', ui.t(page.site === 'PMC' ? '在 PMC 打开原文' : '在 Frontiers 打开原文'));
    let fragment = encodeURIComponent(paragraph?.anchor || '');
    if (paragraph && page.site === 'Frontiers') {
      // The publisher's nearest stable anchor is sometimes a section heading.
      const text = paragraph.text.trim().replace(/\s+/g, ' ');
      const prefix = Array.from(text.slice(0, 322)).slice(0, 160).join('');
      fragment += ':~:text=' + encodeURIComponent(prefix.length < text.length ? prefix.replace(/\s+\S*$/, '') : prefix);
    }
    link.href = page.url + (fragment ? '#' + fragment : '');
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }

  function render(paper, force) {
    const box = get('pmc-saved-readings');
    // Mutations such as attaching a PDF return metadata without the reading archive.
    if (paper && paper.id === activePaper?.id && !Object.hasOwn(paper, 'pmc_browser_notes')) {
      paper.pmc_browser_notes = displayed;
    }
    const records = paper?.pmc_browser_notes;
    activePaper = paper;
    if (records === displayed && !force) return;
    displayed = records;
    box.hidden = !Array.isArray(records) || !records.length;
    const list = box.querySelector('div');
    list.replaceChildren();
    if (box.hidden) return;
    for (const record of [...records].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))) {
      const item = el('details');
      const page = readingSource(record);
      const depths = {quick: '全文速读', deep: '全文精读'};
      const kind = ui.t(record.mode === 'article' ? depths[record.reading_depth] || '整篇解读' : '选段解读');
      item.append(el('summary', [record.question || kind, page?.site, record.created_at?.slice(0, 10)].filter(Boolean).join(' · ')));
      item.addEventListener('toggle', () => {
        if (!item.open || item.children.length > 1) return;
        if (record.selection) item.append(el('blockquote', record.selection));
        const body = el('div');
        body.className = 'markdown-body';
        body.innerHTML = global.BioMarkdown.parseObservation(record.markdown);
        item.append(body);
        if (page) item.append(sourceLink(page));
        if (!record.sources?.length) return;
        const cites = el('details');
        cites.append(el('summary', ui.t('查看引用原文')));
        for (const source of record.sources) {
          const quote = el('blockquote', '[' + source.id + '] ' + (source.section || ''));
          quote.append(el('p', source.text));
          if (page) quote.append(sourceLink(page, source));
          cites.append(quote);
        }
        item.append(cites);
      });
      if (!list.childElementCount && !paper.notes?.trim()) item.open = true;
      list.append(item);
    }
  }

  function hideCode() {
    const code = get('pmc-pair-code');
    code.value = '';
    code.hidden = true;
    get('pmc-pair-status').textContent = '';
    get('pmc-settings').open = false;
  }

  function init(refresh) {
    const code = get('pmc-pair-code'), status = get('pmc-pair-status');
    const acquire = get('pmc-pair'), revoke = get('pmc-revoke');
    try { paired = sessionStorage.getItem('pmc-paired') === '1'; } catch (_) {}
    async function change(method) {
      acquire.disabled = revoke.disabled = true;
      try {
        const res = await fetch('/api/pmc-browser/pair', {method, headers: {'X-BioReader-Client': 'settings'}});
        if (!res.ok) throw new Error();
        paired = method === 'POST';
        try { sessionStorage.setItem('pmc-paired', paired ? '1' : '0'); } catch (_) {}
        if (!paired) {
          code.value = ''; code.hidden = true;
          status.textContent = ui.t('插件连接已断开');
          return;
        }
        const value = (await res.json()).code;
        if (get('settings-modal').hidden || !get('pmc-settings').open) return;
        code.value = value; code.hidden = false;
        try {
          await navigator.clipboard.writeText(value);
          status.textContent = ui.t('连接码已复制');
        } catch (_) {
          code.focus(); code.select();
          status.textContent = ui.t('请复制选中的连接码');
        }
      } catch (_) {
        status.textContent = ui.t(method === 'POST' ? '获取连接码失败，请重试' : '断开连接失败，请重试');
      } finally { acquire.disabled = revoke.disabled = false; }
    }
    async function onReturn() {
      if (!paired || checking || document.hidden) return;
      checking = true;
      try {
        const res = await fetch('/api/pmc-browser/last-save', {cache:'no-store'});
        if (!res.ok) return;
        const marker = (await res.json()).revision;
        if (marker && marker !== revision) { await refresh(); revision = marker; }
      } catch (_) { /* Retry on the next focus. */ }
      finally { checking = false; }
    }
    acquire.addEventListener('click', () => change('POST'));
    revoke.addEventListener('click', () => change('DELETE'));
    global.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    ui.onChange(() => render(activePaper, true));
  }

  global.BioPmcBrowser = {init, hideCode, render};
})(window);
