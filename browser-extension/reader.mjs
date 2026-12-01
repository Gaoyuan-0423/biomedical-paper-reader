export const FRONTIERS_ORIGIN = 'https://www.frontiersin.org/*';

export function sourceForUrl(value) {
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (url.origin === 'https://pmc.ncbi.nlm.nih.gov') {
      const pmcid = /^\/articles\/(PMC[1-9]\d{0,11})\/?$/.exec(url.pathname)?.[1];
      if (pmcid) return {key: pmcid, pmcid, site: 'PMC', url: url.origin + '/articles/' + pmcid + '/'};
    }
    if (url.origin === 'https://www.frontiersin.org') {
      const match = /^\/journals\/([a-z0-9-]+)\/articles\/(10\.3389\/[a-z0-9-]+\.\d{4}\.\d{1,12})\/full\/?$/.exec(url.pathname);
      if (match) return {key: 'frontiers:' + match[2], doi: match[2], site: 'Frontiers',
        url: url.origin + '/journals/' + match[1] + '/articles/' + match[2] + '/full'};
    }
  } catch { /* Missing or unsupported tab URL. */ }
  return null;
}

export function articleKeyForUrl(value) {
  return sourceForUrl(value)?.key || '';
}

export function pmcidForUrl(value) {
  return sourceForUrl(value)?.pmcid || '';
}

export function sourceForArticle(article) {
  const source = sourceForUrl(article?.url);
  if (!source) return null;
  if (source.pmcid) return article.pmcid === source.pmcid ? source : null;
  return typeof article.doi === 'string' && article.doi.toLowerCase() === source.doi ? source : null;
}

export function connectionFrom(value) {
  const match = /^BR1:([1-9]\d{0,4}):([a-f0-9]{64})$/.exec(String(value || '').trim());
  if (!match || Number(match[1]) > 65535) throw Error('连接码格式有误，请从 BioReader 设置中重新复制。');
  return {origin: 'http://127.0.0.1:' + match[1], token: match[2]};
}

export function errorDetail(payload, status) {
  if (typeof payload?.detail === 'string') return payload.detail.slice(0, 600);
  if (Array.isArray(payload?.detail)) return payload.detail.slice(0, 2).map(e => e.msg).join(' / ');
  return 'BioReader 返回错误（HTTP ' + status + '）。';
}

export async function callDesktop(code, operation, input) {
  if (!code) throw Error('请先在连接设置中粘贴本机 BioReader 的连接码。');
  if (!['analyze', 'save'].includes(operation)) throw Error('未知操作。');
  const {origin, token} = connectionFrom(code);
  let response;
  try {
    response = await fetch(origin + '/api/pmc-browser/' + operation, {
      method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + token},
      body: JSON.stringify(input)
    });
  } catch {
    throw Error('无法连接本机 BioReader。请打开支持 PMC 插件的版本，再复制当前连接码。');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if ([401, 403].includes(response.status)) throw Error('连接码已失效或连接被拒绝，请从 BioReader 设置中重新复制。');
    if (response.status === 422 && sourceForUrl(input?.article?.url)?.site === 'Frontiers' &&
        Array.isArray(data.detail) && data.detail.some(e => e.loc?.at(-1) === 'pmcid' && e.type === 'missing')) {
      throw Error('当前连接的桌面版要求 PMCID。请更新到支持 Frontiers 的 BioReader 桌面版。你也可以使用插件模型解读并下载 Markdown。');
    }
    throw Error(errorDetail(data, response.status));
  }
  return data;
}

export function citations(markdown) {
  return [...new Set([...markdown.matchAll(/\[(P[1-9]\d*)\]/g)].map(match => match[1]))];
}

function quoteText(value) {
  return String(value || '').replace(/\r/g, '').trim().split('\n').map(line =>
    '> ' + line.replace(/[<>&]/g, c => ({'<': '&lt;', '>': '&gt;', '&': '&amp;'}[c]))
  ).join('\n');
}

export function articleReadingLabel(depth) {
  if (depth === 'quick') return '全文速读';
  if (depth === 'deep') return '全文精读';
  return '全文解读';
}

export const fileKinds = Object.freeze({fulltext: '正文 PDF', table: '补充表格', supplement: '补充材料', review: '同行评议'});

function markdownLabel(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().replace(/[\\`*_~[\]<>|]/g, '\\$&');
}

export function fileListMarkdown(article, resources) {
  const source = sourceForArticle(article);
  if (!source) throw Error('无法确认文件清单所属的论文。');
  const lines = ['# ' + markdownLabel(article.title), '', '[' + source.site + ' 原文](<' + source.url + '>)'];
  if (article.doi) lines.push('', 'DOI ' + markdownLabel(article.doi));
  lines.push('', '## 论文文件', '');
  for (const {kind, label, url} of resources) {
    const prefix = label === fileKinds[kind] ? '' : fileKinds[kind] + ' · ';
    lines.push('- ' + prefix + '[' + markdownLabel(label) + '](<' + url.replaceAll('&', '&amp;') + '>)');
  }
  const identifier = source.pmcid || source.doi.replace('/', '_');
  return {text: lines.join('\n') + '\n', filename: identifier + '-论文文件.md'};
}

export function markdownFile(record, article) {
  // Older PMC exports can contain only an identifier.
  const source = article.url ? sourceForArticle(article) : sourceForUrl('https://pmc.ncbi.nlm.nih.gov/articles/' + article.pmcid + '/');
  if (!source) throw Error('解读快照中的原文地址与文献标识不符。');
  const {url, site} = source;
  const lines = ['# ' + article.title, '', site + ' 原文：' + url];
  if (article.doi) lines.push('DOI：' + article.doi);
  if (article.pmid) lines.push('PMID：' + article.pmid);
  lines.push('解读时间：' + new Date(record.created).toISOString());
  if (record.mode === 'selection') {
    lines.push('', '## 选段与问题', '', quoteText(record.selection.text), '', record.question || '请解释这段原文。');
  }
  // Reference definitions make the same short markers clickable in standalone Markdown.
  // Separate adjacent markers so a Markdown parser cannot interpret [P1][P2] as one link.
  const linkedText = record.markdown.trim().replace(/\[(P[1-9]\d*)\](?=\[P[1-9]\d*\])/g, '[$1] ');
  const articleLabel = articleReadingLabel(record.reading_depth);
  lines.push('', '## ' + (record.mode === 'article' ? articleLabel : '选段解读'), '', linkedText);
  const cited = new Set(citations(record.markdown));
  const sources = article.paragraphs.filter(p => cited.has(p.id));
  if (sources.length) lines.push('', '## 引用的原文段落');
  for (const p of sources) {
    const anchor = encodeURIComponent(p.anchor || '');
    const text = String(p.text).trim().replace(/\s+/g, ' ');
    const prefix = Array.from(text.slice(0, 322)).slice(0, 160).join('');
    const fragment = prefix.length < text.length ? prefix.replace(/\s+\S*$/, '') : prefix;
    const href = url + '#' + anchor + ':~:text=' + encodeURIComponent(fragment);
    lines.push('', '[' + p.id + ']: <' + href + '>', '', '### ' + p.id + (p.section ? ' · ' + p.section : ''),
      '', '[' + site + ' 原文](<' + href + '>)', '', quoteText(p.text));
  }
  const identifier = source.pmcid || source.doi.replace('/', '_');
  const filename = identifier + '-' + (record.mode === 'article' ? articleLabel : '选段提问') + '-' +
    new Date(record.created).toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/:/g, '-') + '.md';
  return {text: lines.join('\n') + '\n', filename};
}
