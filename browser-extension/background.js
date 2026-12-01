import {publisherSites, sourceForUrl} from './reader.mjs';
import {fontFamilyCss, getTypography, watchTypography} from './typography.mjs';

const articlePatterns = ['https://pmc.ncbi.nlm.nih.gov/articles/PMC*', ...publisherSites.map(site => site.origin + site.pattern)];
const pendingSheets = new Map();
let articleRevision = 0;

// Runs in the article's isolated world. Only the two display values cross the
// boundary. No extension storage or paper text is exposed to this function.
function styleArticle(size, family, expectedUrl, selector) {
  // PLOS identifies the paper in the query string.
  if (location.href.split('#')[0] !== expectedUrl.split('#')[0]) return false;
  let body;
  if (selector) {
    body = document.querySelector(selector);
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
  const source = sourceForUrl(tab?.url);
  if (!tab?.id || !source || tab.discarded) return;
  const selector = publisherSites.find(site => site.site === source.site)?.body || '';
  try {
    const revision = articleRevision;
    const {article} = settings || await getTypography();
    if (revision !== articleRevision) return;
    const [frame] = await chrome.scripting.executeScript({
      target: {tabId: tab.id}, injectImmediately: true, func: styleArticle,
      args: [article.size, fontFamilyCss(article.family), tab.url, selector]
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

// A publisher grant may arrive after the open article has loaded.
chrome.permissions.onAdded.addListener(permissions => {
  if (publisherSites.some(site => permissions.origins?.includes(site.origin + '/*'))) void applyToOpenArticles();
});
