// Favourites collection and offers to people who favourited an item.

// ---------- Offers to favourites ----------

// Offer price for an item: one % for all, or % by price band; never below the
// item's minimum price. null = no offer possible.
function offerPriceFor(item, offers, minPrices = {}) {
  const amount = item.price.amount;
  let percent = offers.percent;
  if (offers.mode === 'tiers') {
    const tier = offers.tiers.find((t) => t.upTo == null || amount <= t.upTo) || offers.tiers[offers.tiers.length - 1];
    if (tier) percent = tier.percent;
  }
  let p = Math.max(1, Math.round(amount * (1 - percent / 100) * 10) / 10);
  const floor = minPrices[item.id];
  if (floor != null && p < floor) p = floor;
  return p < amount ? p : null;
}

// Max 2 messages/offers per buyer per 24 h (all items together).
async function buyerContactedRecently(userId) {
  const { msgLog = {} } = await chrome.storage.local.get('msgLog');
  return (msgLog[userId] || []).filter((t) => Date.now() - t < 86400e3).length >= 2;
}
async function logBuyerContact(userId) {
  const { msgLog = {} } = await chrome.storage.local.get('msgLog');
  msgLog[userId] = [...(msgLog[userId] || []).filter((t) => Date.now() - t < 86400e3), Date.now()];
  for (const k of Object.keys(msgLog)) if (!msgLog[k].some((t) => Date.now() - t < 86400e3)) delete msgLog[k];
  await chrome.storage.local.set({ msgLog });
}

async function getSentOffers() {
  const { sentOffers = {} } = await chrome.storage.local.get('sentOffers');
  return sentOffers;
}

async function markOfferSent(key, info) {
  const sent = await getSentOffers();
  sent[key] = { ts: Date.now(), ...info };
  // Keep the 2000 most recent.
  const keys = Object.keys(sent).sort((a, b) => sent[b].ts - sent[a].ts);
  for (const k of keys.slice(2000)) delete sent[k];
  await chrome.storage.local.set({ sentOffers: sent });
}

// Vinted only keeps favourite notifications for a few days, so every
// favourite seen is stored here: the list per item grows over time.
async function collectFavourites() {
  const fresh = await callVinted('getFavourites');
  const stored = await chrome.storage.local.get('favCollected');
  const firstRun = !stored.favCollected;
  const favCollected = stored.favCollected || {};
  const newOnes = fresh.filter((f) => !favCollected[f.key]);
  if (!firstRun && newOnes.length) {
    const names = newOnes.slice(0, 3).map((f) => f.text).join('\n');
    await notify('favourites', `${newOnes.length} nouveau(x) favori(s)`, names);
  }
  for (const f of fresh) {
    const prev = favCollected[f.key];
    favCollected[f.key] = { ...f, firstSeen: prev?.firstSeen || Date.now(), time: Math.max(f.time, prev?.time || 0) };
  }
  const keys = Object.keys(favCollected).sort((a, b) => favCollected[b].time - favCollected[a].time);
  for (const k of keys.slice(5000)) delete favCollected[k];
  await chrome.storage.local.set({ favCollected });
  await setState({ lastCollect: Date.now() });
  return Object.values(favCollected);
}

// Favourites list, joined with the item details and "offer already sent".
async function listFavourites() {
  const [{ items }, favs, sent, settings, { minPrices = {} }] = await Promise.all([
    callVinted('listItems'),
    collectFavourites(),
    getSentOffers(),
    getSettings(),
    chrome.storage.local.get('minPrices'),
  ]);
  const byId = new Map(items.map((i) => [i.id, i]));
  return favs.map((f) => {
    const item = byId.get(f.itemId);
    return {
      ...f,
      title: item?.title || `Annonce #${f.itemId}`,
      itemPhoto: item?.photo || f.photo,
      price: item?.price || null,
      available: !!item && !item.sold && !item.reserved && !item.hidden,
      offerPrice: item ? offerPriceFor(item, settings.offers, minPrices) : null,
      sent: sent[f.key] || null,
    };
  });
}

let offersRunning = false;

// ops: [{ key, itemId, userId, price, title }]
async function sendOffers(ops) {
  if (offersRunning) throw new Error('Des offres sont déjà en cours d’envoi.');
  offersRunning = true;
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  const results = [];
  try {
    const settings = await getSettings();
    const sent = await getSentOffers();
    for (const op of ops) {
      const state = await getState();
      if (state.offersToday >= settings.offers.maxPerDay) {
        results.push({ ok: false, key: op.key, error: `Limite du jour atteinte (${settings.offers.maxPerDay} offres).` });
        break;
      }
      if (sent[op.key]) continue; // never twice to the same person for the same item
      if (await buyerContactedRecently(op.userId)) {
        results.push({ ok: false, key: op.key, error: 'Déjà contacté 2 fois en 24 h.' });
        continue;
      }
      try {
        const r = await callVinted('sendOffer', op);
        await logBuyerContact(op.userId);
        await markOfferSent(op.key, { price: r.price });
        await setState({ offersToday: state.offersToday + 1 });
        await addHistory({ ok: true, kind: 'offer', title: op.title, price: r.price });
        results.push({ ok: true, key: op.key, price: r.price });
      } catch (e) {
        await addHistory({ ok: false, error: `Offre « ${op.title} » : ${e.message}` });
        results.push({ ok: false, key: op.key, error: e.message });
        if (e.status === 429) break;
      }
      await new Promise((r) => setTimeout(r, 8000 + Math.random() * 12000));
    }
  } finally {
    clearInterval(keepAlive);
    offersRunning = false;
  }
  return results;
}

async function autoOffers() {
  const settings = await getSettings();
  if (!settings.offers.auto || offersRunning) return;
  const state = await getState();
  if (Date.now() - state.lastFavCheck < 15 * 60 * 1000) return; // every 15 min
  await setState({ lastFavCheck: Date.now() });
  const maxAge = settings.offers.maxAgeHours * 3600 * 1000;
  const favs = await listFavourites();
  const ops = favs
    .filter((f) => !f.sent && f.available && Date.now() - f.time < maxAge)
    .filter((f) => f.price && f.price.amount >= settings.offers.minFavPrice && f.offerPrice != null)
    .map((f) => ({ key: f.key, itemId: f.itemId, userId: f.userId, price: f.offerPrice, currency: f.price.currency, title: f.title }));
  if (ops.length) await sendOffers(ops);
}

// Collects new favourites every hour (also when no feature is running),
// so the "Messages" lists keep growing.
async function autoCollect() {
  const state = await getState();
  if (Date.now() - (state.lastCollect || 0) < 60 * 60 * 1000) return;
  await collectFavourites();
}
