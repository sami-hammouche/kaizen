// Republication queue, scheduling, alarms, bulk edits.

// ---------- Queue ----------

async function sleepInterruptible(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end && !stopRequested) {
    await new Promise((r) => setTimeout(r, Math.min(1000, end - Date.now())));
  }
}

async function enqueue(ids) {
  const s = await getState();
  const queue = [...s.queue];
  for (const id of ids) if (!queue.includes(id)) queue.push(id);
  await setState({ queue });
  runQueue();
  return queue.length;
}

async function runQueue() {
  if (running) return;
  running = true;
  stopRequested = false;
  // Keeps the service worker awake during the pauses between items.
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  let consecutiveErrors = 0;

  try {
    while (!stopRequested) {
      const settings = await getSettings();
      let state = await getState();
      if (!state.queue.length) break;
      if (state.todayCount >= settings.dailyLimit) {
        await setState({
          lastError: `Limite du jour atteinte (${settings.dailyLimit}). La suite reprendra demain.`,
        });
        break;
      }

      const id = state.queue[0];
      await setState({ current: id });
      try {
        let saved = null;
        if (settings.keepPhotos) {
          try {
            saved = await ensurePhotos(id);
          } catch {
            saved = null; // fall back to Vinted's current photos
          }
        }
        const r = await callVinted('republish', { id, oldListing: settings.oldListing, savedPhotos: saved?.photos || null });
        if (saved) {
          await photosPut(r.newId, saved);
          if (settings.oldListing === 'delete') await photosDel(id);
        }
        await addHistory({ ok: true, ...r });
        await remapItem(id, r.newId, settings.oldListing);
        state = await getState();
        await setState({ todayCount: state.todayCount + 1, lastError: null });
        // Keep the selection list pointing at the new listing id.
        if (settings.selection.includes(id)) {
          await saveSettings({ selection: settings.selection.map((x) => (x === id ? r.newId : x)) });
        }
        consecutiveErrors = 0;
      } catch (e) {
        consecutiveErrors++;
        await addHistory({ ok: false, oldId: id, error: e.message });
        await setState({ lastError: e.message });
        // Too many requests or repeated failures: stop and let the user look.
        if (e.status === 429 || consecutiveErrors >= 3) {
          await setState({
            lastError: `Arrêt automatique après erreur : ${e.message}`,
          });
          await notify('errors', 'Republication arrêtée', e.message);
          state = await getState();
          await setState({ queue: state.queue.filter((x) => x !== id), current: null });
          break;
        }
      }

      state = await getState();
      await setState({ queue: state.queue.filter((x) => x !== id), current: null });

      if ((await getState()).queue.length && !stopRequested) {
        const delay = settings.minDelay + Math.random() * (settings.maxDelay - settings.minDelay);
        await setState({ nextAt: Date.now() + delay * 1000 });
        await sleepInterruptible(delay * 1000);
      }
    }
  } finally {
    clearInterval(keepAlive);
    running = false;
    await setState({ current: null, nextAt: null });
  }
}

async function stopQueue() {
  stopRequested = true;
  await setState({ queue: [], nextAt: null });
}

// ---------- Scheduling ----------

async function pickScheduledItems(settings) {
  const count = Math.max(1, Number(settings.schedule.count) || 1);
  if (settings.schedule.strategy === 'selection') {
    const picked = settings.selection.slice(0, count);
    // Rotate so the next run takes the following items.
    await saveSettings({ selection: [...settings.selection.slice(count), ...picked] });
    return picked;
  }
  // 'oldest': the oldest active listings (lowest id = published earliest).
  const { items } = await callVinted('listItems');
  return items
    .filter((i) => !i.sold && !i.hidden && !i.reserved && !i.draft)
    .sort((a, b) => a.id - b.id)
    .slice(0, count)
    .map((i) => i.id);
}

async function runScheduleNow() {
  const settings = await getSettings();
  const ids = await pickScheduledItems(settings);
  if (!ids.length) throw new Error('Aucune annonce à republier.');
  await enqueue(ids);
  return ids.length;
}

async function checkSchedule() {
  const settings = await getSettings();
  const sch = settings.schedule;
  if (!sch.enabled) return;
  const now = new Date();
  if (!sch.days.includes(now.getDay())) return;

  const state = await getState();
  const done = state.scheduleDone.date === today() ? state.scheduleDone.times : [];
  const minutesNow = now.getHours() * 60 + now.getMinutes();

  for (const t of sch.times) {
    const [h, m] = t.split(':').map(Number);
    const diff = minutesNow - (h * 60 + m);
    // Run once per time slot, with a 30-minute window if Chrome was asleep.
    if (diff >= 0 && diff < 30 && !done.includes(t)) {
      await setState({ scheduleDone: { date: today(), times: [...done, t] } });
      try {
        await runScheduleNow();
      } catch (e) {
        await addHistory({ ok: false, error: `Planification ${t} : ${e.message}` });
      }
      return;
    }
  }
}

function ensureAlarm() {
  chrome.alarms.create('tick', { periodInMinutes: 1 });
}
chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'tick') return;
  // Nothing runs in the background until the user has opened the dashboard
  // once and read the welcome notice (no surprise Vinted tabs after install).
  const { welcomeSeen } = await chrome.storage.local.get('welcomeSeen');
  if (!welcomeSeen) return;
  await checkSchedule();
  const state = await getState();
  if (state.queue.length && !running) runQueue(); // resume after a restart
  await dailySnapshot();
  try {
    await autoOffers();
  } catch (e) {
    await addHistory({ ok: false, error: `Offres automatiques : ${e.message}` });
  }
  try {
    await autoCollect();
  } catch {
    /* retried next hour */
  }
  try {
    await autoSales();
  } catch {
    /* retried next hour */
  }
  try {
    await autoPriceDrop();
  } catch (e) {
    await addHistory({ ok: false, error: `Baisse de prix automatique : ${e.message}` });
  }
  try {
    await autoMessages();
  } catch (e) {
    await addHistory({ ok: false, error: `Messages automatiques : ${e.message}` });
  }
  try {
    await afterSale();
  } catch (e) {
    await addHistory({ ok: false, error: `Après-vente : ${e.message}` });
  }
  runDueJobs().catch((e) => addHistory({ ok: false, error: `Messages : ${e.message}` }));
  await closeOwnTabIfIdle();
});

// ---------- Bulk edits (hide / show / price) ----------

// ops: [{ id, hidden }] for 'setHidden', [{ id, price }] for 'setPrice'.
async function bulk({ action, ops }) {
  if (!['setHidden', 'setPrice', 'deleteItem'].includes(action)) throw new Error('Action inconnue');
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  const results = [];
  bulkRunning = true;
  try {
    for (const op of ops) {
      try {
        const r = await callVinted(action, op);
        results.push({ ok: true, ...r });
        if (action === 'setPrice') {
          await addHistory({ ok: true, kind: 'price', ...r });
        }
        if (action === 'deleteItem') {
          await addHistory({ ok: true, kind: 'delete', title: op.title || `#${op.id}` });
        }
      } catch (e) {
        results.push({ ok: false, id: op.id, error: e.message });
        await addHistory({ ok: false, oldId: op.id, error: e.message });
        if (e.status === 429) break;
      }
      await new Promise((r) => setTimeout(r, 1500 + Math.random() * 2500));
    }
  } finally {
    clearInterval(keepAlive);
    bulkRunning = false;
  }
  return results;
}
