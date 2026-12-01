// Used in the side panel, service worker and the article's isolated content-script world.
(() => {
  const publisherSites = [
    {id: 'frontiers', site: 'Frontiers', origin: 'https://www.frontiersin.org', pattern: '/journals/*/articles/*/full*', body: 'main .ArticleContent'},
    {id: 'plos', site: 'PLOS', origin: 'https://journals.plos.org', pattern: '/*/article*', body: '#artText'},
    {id: 'nature', site: 'Nature', origin: 'https://www.nature.com', pattern: '/articles/*', body: 'article .c-article-body'},
    {id: 'springer', site: 'SpringerLink', origin: 'https://link.springer.com', pattern: '/article/*', body: 'article .c-article-body'}
  ];

  function sourceForUrl(value) {
    let url;
    try { url = new URL(value); } catch { return null; }
    if (url.username || url.password) return null;
    if (url.origin === 'https://pmc.ncbi.nlm.nih.gov') {
      const pmcid = /^\/articles\/(PMC[1-9]\d{0,11})\/?$/.exec(url.pathname)?.[1];
      return pmcid ? {key: pmcid, pmcid, site: 'PMC', url: url.origin + '/articles/' + pmcid + '/'} : null;
    }
    const publisher = publisherSites.find(item => item.origin === url.origin);
    if (!publisher) return null;
    const path = url.pathname.replace(/\/$/, '');
    if (/\.pdf$/i.test(path)) return null;
    let doi;
    let address = url.origin + path;
    switch (publisher.id) {
      case 'frontiers':
        doi = /^\/journals\/[a-z0-9-]+\/articles\/(10\.3389\/[a-z0-9-]+\.\d{4}\.\d{1,12})\/full$/.exec(path)?.[1];
        break;
      case 'plos': {
        const ids = url.searchParams.getAll('id');
        if (!/^\/[a-z][a-z0-9-]*\/article$/.test(path) || ids.length !== 1 ||
            !/^10\.1371\/journal\.[a-z]+\.\d+$/i.test(ids[0])) return null;
        doi = ids[0].toLowerCase();
        address += '?id=' + doi;
        break;
      }
      case 'nature': {
        const id = /^\/articles\/([a-z0-9][a-z0-9._-]{0,179})$/i.exec(path)?.[1];
        if (!id || !/\d/.test(id)) return null;
        doi = '10.1038/' + id;
        break;
      }
      case 'springer':
        doi = /^\/article\/(10\.\d{4,9}\/[a-z0-9][a-z0-9._()-]{0,179})$/i.exec(path)?.[1];
        break;
    }
    if (!doi) return null;
    doi = doi.toLowerCase();
    return {key: publisher.id + ':' + doi, doi, site: publisher.site, url: address};
  }

  globalThis.BioReaderArticleSources = {publisherSites, sourceForUrl};
})();
