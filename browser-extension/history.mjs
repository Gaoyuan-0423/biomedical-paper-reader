// An article may change on PMC. Keep the exact paragraph snapshot used by each
// answer, and share identical snapshots across all questions about that paper.
let database;
function openDatabase() {
  if (!database) database = new Promise((resolve, reject) => {
    const request = indexedDB.open('bioreader-pmc', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('articles');
      db.createObjectStore('records', {keyPath: 'id'}).createIndex('pmcid', 'pmcid');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { database = null; reject(request.error); };
  });
  return database;
}

async function readStore(name, get) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const request = get(db.transaction(name).objectStore(name));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function recordsFor(pmcid) {
  const rows = await readStore('records', store => store.index('pmcid').getAll(pmcid));
  return rows.sort((a, b) => b.created - a.created);
}

export function snapshotFor(id) {
  return readStore('articles', store => store.get(id));
}

export async function persistRecord(record, article) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(article)));
  const snapshot = Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['articles', 'records'], 'readwrite');
    tx.objectStore('articles').put(article, snapshot);
    tx.objectStore('records').put({...record, snapshot});
    tx.oncomplete = () => resolve(snapshot);
    tx.onabort = () => reject(tx.error || Error('无法保存浏览器解读记录。'));
  });
}
