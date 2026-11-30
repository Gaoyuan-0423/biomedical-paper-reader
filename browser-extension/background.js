import {articleKeyForUrl} from './reader.mjs';
import {fontFamilyCss, getTypography, watchTypography} from './typography.mjs';

const articlePatterns = ['https://pmc.ncbi.nlm.nih.gov/articles/PMC*', 'https://www.frontiersin.org/journals/*/articles/*/full*'];
const pendingSheets = new Map();
let articleRevision = 0;

// Runs in the article's isolated world. Only the two display values cross the
// boundary. No extension storage or paper text is exposed to this function.
function styleArticle(size, family, expectedUrl) {
  const expected = new URL(expectedUrl);
  if (location.origin !== expected.origin || location.pathname !== expected.pathname) return false;
  let body;
  if (location.origin === 'https://www.frontiersin.org') {
    body = document.querySelector('main .ArticleContent');
  } else {
    const article = document.querySelector('main article, article');
    body = article?.querySelector('.main-article-body, .article-body, .body') || article;
  }
  if (!body) return false;
  body.toggleAttribute('data-bioreader-pmc-size', Boolean(size));
  body.toggleAttribute('data-bioreader-pmc-family', Boolean(family));
  if (size) body.style.setProperty('--bioreader-pmc-size', size + 'px');
  else body.style.removeProperty('--bioreader-pmc-size');
  if (family) body.style.setProperty('--bioreader-pmc-family', family);
  else body.style.removeProperty('--bioreader-pmc-family');
  return Boolean(size || family) && !getComputedStyle(document.documentElement).getPropertyValue('--bioreader-pmc-type-sheet');
}

async function applyToTab(tab, settings) {
  if (!tab?.id || !articleKeyForUrl(tab.url) || tab.discarded) return;
  try {
    const revision = articleRevision;
    const {article} = settings || await getTypography();
    if (revision !== articleRevision) return;
    const [frame] = await chrome.scripting.executeScript({
      target: {tabId: tab.id}, func: styleArticle, args: [article.size, fontFamilyCss(article.family), tab.url]
    });
    if (!frame?.result) return;
    // The DOM marker also survives a worker restart. Target the same document
    // in case the tab has navigated between executing the script and adding CSS.
    if (!pendingSheets.has(frame.documentId)) {
      const pending = chrome.scripting.insertCSS({target: {tabId: tab.id, documentIds: [frame.documentId]},
        files: ['pmc-typography.css'], origin: 'USER'}).finally(() => pendingSheets.delete(frame.documentId));
      pendingSheets.set(frame.documentId, pending);
    }
    await pendingSheets.get(frame.documentId);
  } catch {
    // A tab may have been closed, discarded or navigated to another website.
  }
}

async function applyToOpenArticles(settings) {
  const revision = articleRevision;
  const tabs = await chrome.tabs.query({url: articlePatterns});
  if (revision === articleRevision) await Promise.all(tabs.map(tab => applyToTab(tab, settings)));
}

async function configure() {
  await chrome.storage.local.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"});
  await chrome.sidePanel.setPanelBehavior({openPanelOnActionClick: true});
  await applyToOpenArticles();
}

chrome.runtime.onInstalled.addListener(configure);
chrome.runtime.onStartup.addListener(configure);
chrome.tabs.onUpdated.addListener((_id, change, tab) => {
  if (change.status === 'complete' || change.url) void applyToTab(tab);
});
watchTypography(settings => {
  articleRevision++;
  return applyToOpenArticles(settings);
}, 'article');

// A reader can grant Frontiers access after the article has already loaded.
chrome.permissions.onAdded.addListener(permissions => {
  if (permissions.origins?.includes('https://www.frontiersin.org/*')) void applyToOpenArticles();
});
