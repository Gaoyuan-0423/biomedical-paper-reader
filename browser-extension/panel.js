import {articleKeyForUrl, articleReadingLabel, callDesktop, connectionFrom, fileKinds, fileListMarkdown,
  markdownFile, publisherSites, sourceForArticle, sourceForUrl} from './reader.mjs';
import {persistRecord, recordsFor, snapshotFor} from './history.mjs';
import {PROVIDERS, clearModelCredentials, getModelCredentials, getModelSettings, hasModelPermission,
  requestDesktopPermission, saveModelSettings, setModelMode} from './model-providers.mjs';
import {analyzeWithModel} from './model-reader.mjs';

const el = id => document.getElementById(id);
const pageStatus = el('page-status');
const drafts = new Map();
const pending = new Set();
const saving = new Set();
const notices = new Map();
const memoryOnly = new Map();
let view = null;
let revision = 0;
let recordRevision = 0;
let windowId;
let connection = '';
let modelSettings = null;

function draft(articleKey) {
  if (!drafts.has(articleKey)) drafts.set(articleKey, {mode: 'article', readingDepth: 'quick', question: '', selectedId: '', notice: ''});
  return drafts.get(articleKey);
}

function providerForm() {
  if (!modelSettings) return;
  const provider = PROVIDERS.find(item => item.id === el('model-provider').value);
  if (!provider) return;
  const current = provider.id === modelSettings.provider;
  const hasKey = current && modelSettings.hasKey;
  el('model-name').value = current ? modelSettings.model || provider.defaultModel : provider.defaultModel;
  el('model-key').value = '';
  el('model-key-link').href = provider.keyPage;
  el('model-key').placeholder = hasKey ? '已配置密钥，留空可继续使用' : '输入此服务商的 API Key';
  el('model-key').required = !hasKey;
  el('model-remember').checked = !!(hasKey && modelSettings.remember);
  el('clear-model-key').hidden = !hasKey;
  el('model-privacy').textContent = '点击解读时，' + provider.label +
    ' 会收到本次正文或选段以及你的问题，费用按服务商账户计算。默认只在本次浏览器会话保留密钥。';
}

function syncModelControls(fillForm) {
  if (!modelSettings) return;
  const desktop = modelSettings.mode === 'desktop';
  el('model-mode').value = modelSettings.mode;
  el('model-form').hidden = desktop;
  el('download').classList.toggle('primary', !desktop);
  el('save').classList.toggle('primary', desktop);
  el('desktop-model-help').hidden = !desktop;
  el('pair-summary').textContent = desktop ? '连接 BioReader 桌面端' : '连接 BioReader 以保存文献（可选）';
  const provider = PROVIDERS.find(item => item.id === modelSettings.provider);
  el('model-indicator').textContent = desktop ? '解读使用 BioReader 桌面模型' :
    modelSettings.hasKey ? '插件模型 · ' + (provider?.label || '') + ' / ' + modelSettings.model : '插件模型 · 尚未设置密钥';
  if (fillForm) { el('model-provider').value = modelSettings.provider; providerForm(); }
}

function showConnection(open, section = '') {
  el('connection').hidden = !open;
  el('connection-toggle').setAttribute('aria-expanded', String(open));
  el('disconnect').hidden = !connection;
  el('model-key').value = '';
  el('pair-code').value = '';
  if (!open) return;
  syncModelControls(true);
  el('pair-details').open = section === 'pair' || modelSettings?.mode === 'desktop';
  if (section === 'pair') el('pair-code').focus();
  if (section === 'model') el('model-key').focus();
}

async function runAnalysis(input, settings) {
  if (settings.mode === 'desktop') return callDesktop(connection, 'analyze', input);
  const key = await getModelCredentials(settings.provider);
  if (!key || !await hasModelPermission(settings.provider)) {
    showConnection(true, 'model');
    throw Error(key ? '请保存模型设置，并允许插件访问所选服务商。' : '请先填写模型名称和 API Key 并保存。');
  }
  return analyzeWithModel(input, {provider: settings.provider, model: settings.model}, key);
}

function pageMessage(message) {
  view = null;
  recordRevision++;
  el('workspace').hidden = true;
  el('article-resources').open = false;
  el('publisher-grants').hidden = true;
  pageStatus.hidden = false;
  pageStatus.textContent = message;
}

function updateControls() {
  if (!view) return;
  const state = draft(view.articleKey);
  const selection = state.mode === 'selection';
  const deep = state.readingDepth === 'deep';
  const running = pending.has(view.articleKey);
  el('whole-mode').setAttribute('aria-pressed', String(!selection && !deep));
  el('deep-mode').setAttribute('aria-pressed', String(!selection && deep));
  el('selection-mode').setAttribute('aria-pressed', String(selection));
  for (const button of document.querySelectorAll('.modes button')) button.disabled = running;
  el('reading-guide').hidden = selection;
  el('reading-guide').textContent = deep ? '按章节梳理研究方法、关键证据与局限。' : '概括研究问题、主要结论和局限，长文优先读摘要和关键段落。';
  el('selection-box').hidden = !selection;
  el('selected-text').textContent = view.selection?.text || '请在左侧论文中选中一段原文。';
  if (el('question').value !== state.question) el('question').value = state.question;
  el('analyze').textContent = running ? '正在解读…' : selection ? '就选段提问' : deep ? '开始精读' : '开始速读';
  el('analyze').disabled = running;
  el('analysis-status').textContent = running ? '正在分析原文，长文可能需要几分钟。' : state.notice;
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({active: true, windowId});
  return tab;
}

async function sendToArticle(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    // A reloaded article can already be visible while publisher assets are still loading.
    await chrome.scripting.executeScript({target: {tabId}, files: ['article-source.js', 'pmc-content.js'], injectImmediately: true});
    return chrome.tabs.sendMessage(tabId, message);
  }
}

async function readTab(tab, includeResources = false) {
  const articleKey = articleKeyForUrl(tab?.url);
  if (!articleKey || !Number.isInteger(tab.id)) throw Error('请在当前标签页打开支持的论文全文页。');
  const data = await sendToArticle(tab.id, {type: 'pmc:read', includeResources});
  if (!data?.ok || !data.article?.paragraphs?.length) throw Error(data?.error || '暂时无法读取文章正文，请等待全文加载后重试。');
  if (sourceForArticle(data.article)?.key !== articleKey) throw Error('标签页已切换，请在当前论文中重试。');
  return {tabId: tab.id, articleKey, article: data.article, selection: data.selection || null,
    resources: (data.resources || []).filter(file => Object.hasOwn(fileKinds, file.kind) &&
      typeof file.label === 'string' && file.url?.startsWith('https://'))};
}

function renderResources(resources) {
  const list = el('resource-list');
  list.replaceChildren();
  el('article-resources').hidden = !resources.length;
  el('resource-summary').textContent = '论文文件（' + resources.length + '）';
  for (const file of resources) {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = file.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = file.label;
    item.append(link);
    if (fileKinds[file.kind] !== file.label) {
      const kind = document.createElement('span');
      kind.textContent = fileKinds[file.kind];
      item.append(kind);
    }
    list.append(item);
  }
}

async function allRecords(articleKey) {
  const fallback = [...memoryOnly.values()].map(value => value.record).filter(r => r.articleKey === articleKey);
  const persisted = await recordsFor(articleKey).catch(() => []);
  return [...fallback, ...persisted].sort((a, b) => b.created - a.created);
}

function renderHistory() {
  const items = view.records;
  const select = el('history');
  select.replaceChildren();
  el('reading').hidden = !items.length;
  if (!items.length) {
    recordRevision++;
    el('answer').replaceChildren();
    el('result-context').textContent = '';
    el('record-status').textContent = '';
    return;
  }
  const state = draft(view.articleKey);
  for (const record of items) {
    const date = new Date(record.created);
    const dateText = date.toLocaleString('zh-CN', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'});
    const label = (record.mode === 'article' ? articleReadingLabel(record.reading_depth) : record.question || '解释选段') + ' · ' + dateText;
    select.add(new Option(label, record.id));
  }
  if (!items.some(item => item.id === state.selectedId)) state.selectedId = items[0].id;
  select.value = state.selectedId;
  renderRecord();
}

function selectedRecord() {
  return view?.records.find(item => item.id === el('history').value);
}

async function snapshot(record) {
  const article = memoryOnly.get(record.id)?.article || await snapshotFor(record.snapshot);
  if (!article || sourceForArticle(article)?.key !== record.articleKey) throw Error('这次解读的原文快照不可用。');
  return article;
}

function renderMarkdown(markdown, article) {
  const target = el('answer');
  // Use the same bundled safe renderer as BioReader's figure observations.
  // It escapes raw HTML and does not fetch Markdown images.
  target.innerHTML = window.BioMarkdown.parseObservation(markdown);
  for (const table of target.querySelectorAll('table')) {
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll';
    table.replaceWith(wrapper);
    wrapper.append(table);
  }
  const sources = new Set(article.paragraphs.map(p => p.id));
  const tree = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
  const texts = [];
  while (tree.nextNode()) texts.push(tree.currentNode);
  for (const node of texts) {
    if (node.parentElement.closest('code,pre,a')) continue;
    const content = node.nodeValue;
    const matches = [...content.matchAll(/\[(P[1-9]\d*)\]/g)].filter(match => sources.has(match[1]));
    if (!matches.length) continue;
    const frag = document.createDocumentFragment();
    let start = 0;
    for (const match of matches) {
      frag.append(content.slice(start, match.index));
      const ref = document.createElement('button');
      ref.type = 'button';
      ref.className = 'ref';
      ref.dataset.sourceId = match[1];
      ref.textContent = match[0];
      ref.title = '在原文中定位 ' + match[1];
      frag.append(ref);
      start = match.index + match[0].length;
    }
    frag.append(content.slice(start));
    node.replaceWith(frag);
  }
}

async function renderRecord() {
  const token = ++recordRevision;
  const record = selectedRecord();
  if (!record) return;
  const context = el('result-context');
  context.hidden = record.mode !== 'selection';
  context.textContent = record.mode === 'selection' ? (record.question || '解释这段原文') + ' · ' + record.selection.text : '';
  el('answer').textContent = record.markdown;
  el('record-status').textContent = notices.get(record.id) || '';
  el('save').disabled = saving.has(record.id);
  try {
    const article = await snapshot(record);
    if (token === recordRevision) renderMarkdown(record.markdown, article);
  } catch (error) {
    if (token === recordRevision) el('record-status').textContent = error.message;
  }
}

async function refresh() {
  const token = ++revision;
  try {
    const tab = await activeTab();
    if (token !== revision) return;
    const source = sourceForUrl(tab?.url);
    const key = source?.key;
    if (!source || !source.pmcid) {
      // Browsers can hide tab.url until the reader grants access to that publisher.
      const candidates = tab?.url ? publisherSites.filter(site => site.site === source?.site) : publisherSites;
      const permissions = await Promise.all(candidates.map(site => chrome.permissions.contains({origins: [site.origin + '/*']})));
      if (token !== revision) return;
      const missing = candidates.filter((_, index) => !permissions[index]);
      if (!source || missing.length) {
        pageMessage(missing.length && source ? '请启用 ' + source.site + ' 官网阅读。' :
          '请打开 PMC、Frontiers、PLOS、Nature 或 SpringerLink 的 HTML 论文全文页。' +
          (missing.length ? '首次阅读期刊官网时，请启用对应网站。' : ''));
        for (const site of publisherSites) el('grant-' + site.id).hidden = !missing.includes(site);
        el('publisher-grants').hidden = !missing.length;
        return;
      }
    }
    if (tab.id !== view?.tabId || key !== view.articleKey) pageMessage('正在读取论文正文…');
    const next = await readTab(tab, true);
    next.records = await allRecords(next.articleKey);
    if (token !== revision) return;
    view = next;
    pageStatus.hidden = true;
    el('publisher-grants').hidden = true;
    el('workspace').hidden = false;
    el('paper-meta').textContent = (next.article.pmcid || next.article.doi) + ' · ' + next.article.paragraphs.length + ' 个原文段落';
    el('paper-title').textContent = next.article.title;
    renderResources(next.resources);
    updateControls();
    renderHistory();
  } catch (error) {
    if (token === revision) pageMessage(error.message);
  }
}

async function currentSource(expected) {
  const tab = await activeTab();
  if (tab?.id !== expected.tabId || articleKeyForUrl(tab.url) !== expected.articleKey) {
    throw Error('当前标签已切换，请回到对应的论文页面。');
  }
  return readTab(tab);
}

function chooseMode(mode, readingDepth) {
  if (!view) return;
  const state = draft(view.articleKey);
  state.mode = mode;
  if (mode === 'article') state.readingDepth = readingDepth;
  state.notice = '';
  updateControls();
}

async function readSelection(expected = view) {
  if (!expected) return;
  try {
    const next = await currentSource(expected);
    if (view?.tabId === next.tabId && view.articleKey === next.articleKey) {
      view.selection = next.selection;
      updateControls();
    }
  } catch (error) {
    if (expected === view) {
      draft(view.articleKey).notice = error.message;
      updateControls();
    }
  }
}

function requireConnection() {
  if (!connection) {
    showConnection(true, 'pair');
    throw Error('请先粘贴 BioReader 连接码。');
  }
}

async function analyze() {
  const expected = view;
  if (!expected) return;
  const articleKey = expected.articleKey;
  if (pending.has(articleKey)) return;
  const state = draft(articleKey);
  const {mode, readingDepth, question} = state;
  state.notice = '';
  pending.add(articleKey);
  updateControls();
  try {
    const settings = modelSettings;
    if (settings.mode === 'desktop') {
      requireConnection();
      await requestDesktopPermission();
    } else if (!settings.hasKey) {
      showConnection(true, 'model');
      throw Error('请先填写插件模型设置。');
    }
    const source = await currentSource(expected);
    const selection = mode === 'selection' ? source.selection : null;
    if (mode === 'selection' && (!selection?.text || !selection.paragraphIds?.length)) {
      throw Error('请先在左边选中论文中的一段原文，再提交问题。');
    }
    const input = {article: source.article, mode};
    if (mode === 'article') input.reading_depth = readingDepth;
    if (selection) Object.assign(input, {selection, question: question.trim() || '请解释这段原文。'});
    const data = await runAnalysis(input, settings);
    if (typeof data.markdown !== 'string' || !data.markdown.trim()) throw Error('模型未返回解读正文，请重试。');
    const record = {id: crypto.randomUUID(), articleKey, mode, question: input.question || '', selection, markdown: data.markdown, created: Date.now()};
    const genericDesktopResult = mode === 'article' && settings.mode === 'desktop' && data.reading_depth !== readingDepth;
    if (mode === 'article' && !genericDesktopResult) record.reading_depth = readingDepth;
    try {
      record.snapshot = await persistRecord(record, source.article);
      state.notice = '解读已保存在此浏览器。';
    } catch {
      memoryOnly.set(record.id, {record, article: source.article});
      notices.set(record.id, '浏览器本地记录写入失败。请在关闭侧栏前下载 Markdown 或保存到 BioReader。');
    }
    if (genericDesktopResult) {
      state.notice = '桌面端返回了通用的全文解读。要指定速读或精读，请更新 BioReader 桌面版，或在设置中选择「插件独立解读」。';
    }
    state.selectedId = record.id;
    if (view?.articleKey === articleKey) {
      const activeView = view;
      const records = await allRecords(articleKey);
      if (view === activeView) { view.records = records; renderHistory(); }
    }
  } catch (error) {
    state.notice = error.message;
  } finally {
    pending.delete(articleKey);
    if (view?.articleKey === articleKey) updateControls();
  }
}

function recordMessage(id, msg) {
  notices.set(id, msg);
  if (selectedRecord()?.id === id) el('record-status').textContent = msg;
}

async function jump(id) {
  const record = selectedRecord();
  const expected = view;
  if (!record || !expected) return;
  try {
    const article = await snapshot(record);
    const tab = await activeTab();
    if (tab?.id !== expected.tabId || articleKeyForUrl(tab.url) !== record.articleKey) {
      throw Error('此引用属于 ' + article.title + '，请切回该论文标签页。');
    }
    const p = article.paragraphs.find(p => p.id === id);
    if (!p) throw Error('这次解读没有该原文段落。');
    const reply = await sendToArticle(tab.id, {type: 'pmc:jump', articleKey: record.articleKey, pmcid: article.pmcid, id, text: p.text, section: p.section, anchor: p.anchor});
    if (!reply?.ok) throw Error(reply?.error || '当前网页中找不到这段原文。');
    recordMessage(record.id, '已在原文中定位 ' + id + '。');
  } catch (error) { recordMessage(record.id, error.message); }
}

async function save() {
  const record = selectedRecord();
  if (!record || saving.has(record.id)) return;
  saving.add(record.id);
  el('save').disabled = true;
  try {
    requireConnection();
    await requestDesktopPermission();
    const article = await snapshot(record);
    const input = {article, mode: record.mode, markdown: record.markdown};
    if (record.mode === 'article' && record.reading_depth) input.reading_depth = record.reading_depth;
    if (record.selection) Object.assign(input, {selection: record.selection, question: record.question});
    const data = await callDesktop(connection, 'save', input);
    if (!data.paperId) throw Error('BioReader 未返回文献条目，无法确认是否保存。');
    recordMessage(record.id, data.duplicate ? '已在对应文献下找到相同解读。' : '已保存到 BioReader 的对应文献。');
  } catch (error) { recordMessage(record.id, error.message); }
  finally {
    saving.delete(record.id);
    if (selectedRecord()?.id === record.id) el('save').disabled = false;
  }
}

function downloadMarkdown({filename, text}) {
  const url = URL.createObjectURL(new Blob([text], {type: 'text/markdown;charset=utf-8'}));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function download() {
  const record = selectedRecord();
  if (!record) return;
  try {
    downloadMarkdown(markdownFile(record, await snapshot(record)));
    recordMessage(record.id, '已将 Markdown 交给浏览器下载。');
  } catch (error) { recordMessage(record.id, error.message); }
}

for (const site of publisherSites) {
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'grant-' + site.id;
  button.textContent = '启用 ' + site.site + ' 官网阅读';
  button.onclick = async () => {
    try {
      if (await chrome.permissions.request({origins: [site.origin + '/*']})) await refresh();
      else pageStatus.textContent = '要阅读 ' + site.site + ' 正文，请允许插件访问 ' + new URL(site.origin).hostname + '。';
    } catch {
      pageStatus.textContent = '未能启用 ' + site.site + '，请检查浏览器的网站访问设置。';
    }
  };
  el('publisher-grants').append(button);
}
el('model-provider').onchange = () => { providerForm(); el('model-message').textContent = ''; };
el('model-mode').onchange = async () => {
  const mode = el('model-mode').value;
  el('model-mode').disabled = true;
  try {
    await setModelMode(mode);
    modelSettings = await getModelSettings();
    syncModelControls(true);
    el('pair-details').open = mode === 'desktop';
    el('model-message').textContent = mode === 'desktop' ? '已切换到桌面模型。' : '已切换到插件独立解读。';
  } catch (error) {
    syncModelControls(true);
    el('model-message').textContent = error.message;
  } finally { el('model-mode').disabled = false; }
};
el('model-form').onsubmit = async event => {
  event.preventDefault();
  el('model-save').disabled = true;
  try {
    // Keep the optional host permission request in the save button's user gesture.
    await saveModelSettings({provider: el('model-provider').value, model: el('model-name').value.trim(),
      apiKey: el('model-key').value.trim(), remember: el('model-remember').checked});
    modelSettings = await getModelSettings();
    syncModelControls(true);
    el('model-message').textContent = '已保存插件模型设置。';
    showConnection(false);
    if (view) { draft(view.articleKey).notice = '已保存插件模型设置。'; updateControls(); }
  } catch (error) {
    el('model-message').textContent = error.message;
  } finally { el('model-save').disabled = false; }
};
el('clear-model-key').onclick = async () => {
  try {
    await clearModelCredentials(el('model-provider').value);
    modelSettings = await getModelSettings();
    syncModelControls(true);
    el('model-message').textContent = '已清除该服务商的密钥。';
  } catch (error) { el('model-message').textContent = error.message; }
};
el('connection-toggle').onclick = () => showConnection(el('connection').hidden);
el('pair-form').onsubmit = async event => {
  event.preventDefault();
  try {
    const value = el('pair-code').value.trim();
    connectionFrom(value);
    await requestDesktopPermission();
    // Preserve independent mode for first-time users who pair solely to archive.
    await setModelMode(modelSettings.mode);
    await chrome.storage.local.set({pmcConnection: value});
    connection = value;
    el('pair-code').value = '';
    showConnection(false);
    if (view) { draft(view.articleKey).notice = '已保存本机连接码。'; updateControls(); }
  } catch (error) { el('connection-message').textContent = error.message; }
};
el('disconnect').onclick = async () => {
  await setModelMode(modelSettings.mode);
  await chrome.storage.local.remove('pmcConnection');
  connection = '';
  el('disconnect').hidden = true;
  el('connection-message').textContent = '已清除本机连接码。';
};
el('whole-mode').onclick = () => chooseMode('article', 'quick');
el('deep-mode').onclick = () => chooseMode('article', 'deep');
el('selection-mode').onclick = () => { chooseMode('selection'); readSelection(); };
el('question').oninput = () => { if (view) draft(view.articleKey).question = el('question').value; };
el('read-selection').onclick = () => readSelection();
el('analyze').onclick = analyze;
el('history').onchange = () => { draft(view.articleKey).selectedId = el('history').value; renderRecord(); };
el('answer').onclick = event => { const ref = event.target.closest('.ref'); if (ref) jump(ref.dataset.sourceId); };
el('save').onclick = save;
el('download').onclick = download;
el('download-resources').onclick = () => {
  if (view?.resources.length) downloadMarkdown(fileListMarkdown(view.article, view.resources));
};

async function start() {
  windowId = (await chrome.windows.getCurrent()).id;
  const [stored, settings] = await Promise.all([chrome.storage.local.get('pmcConnection'), getModelSettings()]);
  connection = stored.pmcConnection || '';
  modelSettings = settings;
  for (const provider of PROVIDERS) el('model-provider').add(new Option(provider.label, provider.id));
  syncModelControls(true);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.pmcConnection) {
      connection = changes.pmcConnection.newValue || '';
      el('disconnect').hidden = !connection;
    }
    if (changes.pmcModelMode || changes.pmcModelConfig || changes.pmcSessionModelKey) {
      getModelSettings().then(settings => {
        modelSettings = settings;
        syncModelControls(el('connection').hidden);
      }).catch(error => { el('model-message').textContent = error.message; });
    }
  });
  chrome.tabs.onActivated.addListener(info => { if (info.windowId === windowId) refresh(); });
  const refreshSiteAccess = change => {
    if (publisherSites.some(site => change.origins?.includes(site.origin + '/*'))) refresh();
  };
  chrome.permissions.onAdded.addListener(refreshSiteAccess);
  chrome.permissions.onRemoved.addListener(refreshSiteAccess);
  chrome.tabs.onUpdated.addListener((id, change, tab) => {
    if (tab.windowId === windowId && tab.active && (change.url || change.status === 'complete')) refresh();
  });
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (message?.type === 'pmc:selectionChanged' && sender.tab?.id === view?.tabId && view &&
        draft(view.articleKey).mode === 'selection') readSelection();
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  if (settings.mode === 'desktop' ? !connection : !settings.hasKey) showConnection(true);
  await refresh();
}
start().catch(error => pageMessage(error.message));
