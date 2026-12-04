// Scheduled and automatic messages to favourites, after-sale messages and ratings.

// ---------- Scheduled messages to people who favourited an item ----------

let messagesRunning = false;

const fillTemplate = (text, job) =>
  text
    .replaceAll('{titre}', job.title)
    .replaceAll('{prix}', job.price != null ? `${String(job.price.toFixed(2)).replace('.', ',')} €` : '');

async function getJobs() {
  const { msgJobs = [] } = await chrome.storage.local.get('msgJobs');
  return msgJobs;
}
async function saveJob(job) {
  const jobs = await getJobs();
  const i = jobs.findIndex((j) => j.id === job.id);
  if (i >= 0) jobs[i] = job;
  else jobs.unshift(job);
  await chrome.storage.local.set({ msgJobs: jobs.slice(0, 100) });
}

// Who favourited each item (collected), with "already contacted" flags.
async function favouritesByItem() {
  let favs;
  try {
    favs = await collectFavourites();
  } catch {
    favs = Object.values((await chrome.storage.local.get('favCollected')).favCollected || {});
  }
  const { sentMessages = {} } = await chrome.storage.local.get('sentMessages');
  const by = {};
  for (const f of favs) {
    (by[f.itemId] = by[f.itemId] || []).push({ ...f, contacted: sentMessages[f.key] || null });
  }
  for (const k in by) by[k].sort((a, b) => b.time - a.time);
  return by;
}

// job: { itemId, title, price, text | texts[], at, recipients: [{ key, userId, text }], auto? }
// With several texts, each person gets one picked at random.
async function createJob(job) {
  const texts = (job.texts?.length ? job.texts : [job.text]).map((t) => (t || '').trim()).filter(Boolean);
  if (!texts.length) throw new Error('Écris un message.');
  if (!job.recipients?.length) throw new Error('Choisis au moins une personne.');
  if (texts.some((t) => t.length > 1000)) throw new Error('Message trop long (1000 caractères max).');
  const full = { ...job, texts, text: texts[0], id: crypto.randomUUID(), status: 'scheduled', done: {}, createdAt: Date.now() };
  await saveJob(full);
  if (full.at <= Date.now()) runDueJobs();
  return full;
}

async function cancelJob({ id }) {
  const job = (await getJobs()).find((j) => j.id === id);
  if (!job) return;
  job.status = 'cancelled';
  await saveJob(job);
}

async function runDueJobs() {
  if (messagesRunning) return;
  // 'running' here means the service worker was stopped mid-job: resume it.
  const job = (await getJobs()).find((j) => (j.status === 'scheduled' || j.status === 'running') && j.at <= Date.now());
  if (!job) return;
  messagesRunning = true;
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  try {
    job.status = 'running';
    await saveJob(job);
    const settings = await getSettings();
    let errorsInARow = 0;
    for (const r of job.recipients) {
      const fresh = (await getJobs()).find((j) => j.id === job.id);
      if (fresh?.status === 'cancelled') return;
      if (job.done[r.userId]) continue;
      const { sentMessages = {} } = await chrome.storage.local.get('sentMessages');
      if (sentMessages[r.key]) {
        job.done[r.userId] = 'déjà contacté';
        continue;
      }
      const state = await getState();
      if ((state.messagesToday || 0) >= settings.messages.maxPerDay) {
        job.status = 'scheduled'; // resumes tomorrow
        job.note = `Limite du jour atteinte (${settings.messages.maxPerDay}), la suite part demain.`;
        await saveJob(job);
        return;
      }
      if (await buyerContactedRecently(r.userId)) {
        job.done[r.userId] = 'déjà contacté 2 fois en 24 h';
        await saveJob(job);
        continue;
      }
      const texts = job.texts?.length ? job.texts : [job.text];
      const text = texts[Math.floor(Math.random() * texts.length)];
      try {
        await callVinted('sendMessage', { itemId: job.itemId, userId: r.userId, text: fillTemplate(text, job) });
        await logBuyerContact(r.userId);
        sentMessages[r.key] = Date.now();
        await chrome.storage.local.set({ sentMessages });
        await setState({ messagesToday: (state.messagesToday || 0) + 1 });
        job.done[r.userId] = 'ok';
        errorsInARow = 0;
      } catch (e) {
        job.done[r.userId] = 'erreur : ' + e.message;
        errorsInARow++;
        if (e.status === 429 || errorsInARow >= 3) {
          job.status = 'error';
          job.note = `Arrêt après erreur : ${e.message}`;
          await saveJob(job);
          await addHistory({ ok: false, error: `Messages « ${job.title} » : ${e.message}` });
          await notify('errors', 'Envoi de messages arrêté', `${job.title} : ${e.message}`);
          return;
        }
      }
      job.note = null;
      await saveJob(job);
      // Long random pause: many identical messages in a row look like spam.
      await new Promise((res) => setTimeout(res, 25000 + Math.random() * 35000));
    }
    job.status = 'done';
    await saveJob(job);
    const ok = Object.values(job.done).filter((v) => v === 'ok').length;
    await addHistory({ ok: true, kind: 'messages', title: job.title, count: ok });
  } finally {
    clearInterval(keepAlive);
    messagesRunning = false;
  }
}

// ---------- Automatic messages to new favourites ----------

async function getUserCached(id) {
  const { userCache = {} } = await chrome.storage.local.get('userCache');
  const c = userCache[id];
  if (c && Date.now() - c.ts < 7 * 86400e3) return c;
  const u = await callVinted('getUser', { id });
  userCache[id] = { ...u, ts: Date.now() };
  const keys = Object.keys(userCache);
  if (keys.length > 3000) for (const k of keys.slice(0, keys.length - 3000)) delete userCache[k];
  await chrome.storage.local.set({ userCache });
  return userCache[id];
}

async function autoMessages() {
  const settings = await getSettings();
  const am = settings.autoMsg;
  if (!am.enabled || !am.templates.length) return { jobs: 0 };
  const state = await getState();
  if (Date.now() - (state.lastAutoMsg || 0) < 5 * 60 * 1000) return { jobs: 0 }; // every 5 min
  await setState({ lastAutoMsg: Date.now() });

  const [favs, { items }, store, jobs] = await Promise.all([
    collectFavourites(),
    callVinted('listItems'),
    chrome.storage.local.get(['sentMessages', 'skippedFavs']),
    getJobs(),
  ]);
  const sentMessages = store.sentMessages || {};
  const skipped = store.skippedFavs || {};
  const pending = new Set(
    jobs.filter((j) => j.status === 'scheduled' || j.status === 'running').flatMap((j) => j.recipients.map((r) => r.key))
  );
  const byId = new Map(items.map((i) => [i.id, i]));
  const now = Date.now();
  const candidates = favs
    .filter((f) => now - f.time >= am.minAgeMin * 60e3 && now - f.time <= am.maxAgeHours * 3600e3)
    .filter((f) => !sentMessages[f.key] && !skipped[f.key] && !pending.has(f.key))
    .filter((f) => {
      const it = byId.get(f.itemId);
      return it && !it.sold && !it.reserved && !it.draft && !it.hidden;
    })
    .sort((a, b) => b.time - a.time); // newest favourites first

  const byItem = {};
  for (const f of candidates) {
    if (am.minRating > 0) {
      try {
        const u = await getUserCached(f.userId);
        if (u.rating == null || u.rating < am.minRating) {
          skipped[f.key] = `note ${u.rating ?? 'aucune'}`;
          continue;
        }
      } catch {
        continue; // retry next time
      }
    }
    (byItem[f.itemId] = byItem[f.itemId] || []).push({ key: f.key, userId: f.userId, text: f.text });
  }
  await chrome.storage.local.set({ skippedFavs: skipped });

  let count = 0;
  for (const [itemId, recipients] of Object.entries(byItem)) {
    const it = byId.get(Number(itemId));
    await createJob({ itemId: it.id, title: it.title, price: it.price.amount, texts: am.templates, at: Date.now(), recipients, auto: true });
    count++;
  }
  return { jobs: count };
}

// ---------- After-sale: thank-you message and rating ----------

async function afterSale() {
  const settings = await getSettings();
  const as = settings.afterSale;
  if (!as.thanks && !as.rate) return;
  const state = await getState();
  if (Date.now() - (state.lastAfterSale || 0) < 30 * 60 * 1000) return; // every 30 min
  await setState({ lastAfterSale: Date.now() });

  const orders = await callVinted('listOrders', { pages: 2 });
  const { afterSaleLog = { thanks: {}, rated: {} } } = await chrome.storage.local.get('afterSaleLog');
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  try {
    for (const o of orders) {
      if (o.date < as.since || o.userStatus === 'failed') continue;
      if (as.thanks && as.thanksTexts.length && !afterSaleLog.thanks[o.tx] && Date.now() - o.date < 48 * 3600e3) {
        const t = as.thanksTexts[Math.floor(Math.random() * as.thanksTexts.length)];
        try {
          await callVinted('replyInConversation', { conversationId: o.conversationId, text: fillTemplate(t, { title: o.title, price: o.price }) });
          afterSaleLog.thanks[o.tx] = Date.now();
          await addHistory({ ok: true, kind: 'thanks', title: o.title });
        } catch (e) {
          afterSaleLog.thanks[o.tx] = 'erreur';
          await addHistory({ ok: false, error: `Message après-vente « ${o.title} » : ${e.message}` });
        }
        await new Promise((r) => setTimeout(r, 15000 + Math.random() * 20000));
      }
      if (as.rate && o.userStatus === 'completed' && !afterSaleLog.rated[o.tx]) {
        try {
          await callVinted('leaveFeedback', { transactionId: o.tx, rating: 5, comment: as.rateComment });
          afterSaleLog.rated[o.tx] = Date.now();
          await addHistory({ ok: true, kind: 'rated', title: o.title });
        } catch (e) {
          afterSaleLog.rated[o.tx] = 'erreur'; // never retried in a loop
          await addHistory({ ok: false, error: `Évaluation « ${o.title} » : ${e.message}` });
        }
        await new Promise((r) => setTimeout(r, 10000 + Math.random() * 15000));
      }
      await chrome.storage.local.set({ afterSaleLog });
    }
  } finally {
    clearInterval(keepAlive);
  }
}
