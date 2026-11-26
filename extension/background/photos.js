// Saved original photos (IndexedDB).

// ---------- Saved original photos (IndexedDB, extension storage) ----------

let dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('kaizen', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('photos');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}
async function idb(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('photos', mode);
    const req = fn(tx.objectStore('photos'));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}
const photosGet = (id) => idb('readonly', (s) => s.get(String(id)));
const photosPut = (id, rec) => idb('readwrite', (s) => s.put(rec, String(id)));
const photosDel = (id) => idb('readwrite', (s) => s.delete(String(id)));
const photosCount = () => idb('readonly', (s) => s.count());
const photosClear = () => idb('readwrite', (s) => s.clear());

// Saves the item's photos the first time, then always reuses that copy.
async function ensurePhotos(id) {
  const rec = await photosGet(id);
  if (rec?.photos?.length) return rec;
  const urls = await callVinted('getPhotoUrls', { id });
  const photos = [];
  for (const u of urls) photos.push(await fetchImage(u));
  const fresh = { photos, savedAt: Date.now() };
  await photosPut(id, fresh);
  return fresh;
}

async function saveAllPhotos() {
  const { items } = await callVinted('listItems');
  let saved = 0;
  for (const it of items.filter((i) => !i.sold)) {
    if ((await photosGet(it.id))?.photos?.length) continue;
    try {
      await ensurePhotos(it.id);
      saved++;
    } catch {
      /* listing being checked by Vinted: next time */
    }
    await new Promise((r) => setTimeout(r, 500 + Math.random() * 800));
  }
  return { saved, total: await photosCount() };
}
