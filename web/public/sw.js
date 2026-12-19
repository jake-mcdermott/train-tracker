// Lets browsers install the map as an app, and makes it open instantly: the page
// comes from the last saved copy straight away while a fresh one is fetched for
// next time. (The page draws the trains written into it only if they're recent,
// and checks for new ones as soon as it starts.) Live train data always comes
// from the network.
const PAGE = 'tt-page-v2';
const ASSETS = 'tt-assets-v1';
const PAGE_KEY = '/trains';
/** Saved script/style/font files kept, newest first: a few deploys' worth. */
const MAX_ASSETS = 30;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  // Caches from older versions of this worker.
  const keep = new Set([PAGE, ASSETS]);
  for (const name of await caches.keys()) if (name.startsWith('tt-') && !keep.has(name)) await caches.delete(name);
  await self.clients.claim();
})()));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Vite's hashed bundles never change, and each deploy deletes the old ones from the
  // server, so a saved page needs its own copies of the files it was built with.
  if (url.pathname.startsWith('/trains/assets/')) {
    e.respondWith(assetFor(req));
    return;
  }

  // The map page itself (/trains, with or without a ?train= link); any other page,
  // and all data, goes straight to the network.
  if (req.mode !== 'navigate' || !/^\/trains\/?$/.test(url.pathname)) return;
  const fresh = fetch(req).then(async (res) => {
    // Not a redirect: a page that came from another address (www.jake.ie → jake.ie)
    // would be saved here as this one, and its data requests would then fail.
    if (res.ok && !res.redirected) await (await caches.open(PAGE)).put(PAGE_KEY, res.clone());
    return res;
  });
  e.waitUntil(fresh.catch(() => {})); // let the copy for next time finish saving
  e.respondWith((async () => {
    const saved = await (await caches.open(PAGE)).match(PAGE_KEY);
    return saved ?? fresh.catch(() => Response.error()); // first visit: nothing saved yet
  })());
});

async function assetFor(req) {
  const cache = await caches.open(ASSETS);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    await cache.put(req, res.clone());
    // Oldest out first (keys come back in the order they were saved).
    const keys = await cache.keys();
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ASSETS))) await cache.delete(old);
  }
  return res;
}

// Train alarms: the server pushes { title, body, train, alarm, stage }.
self.addEventListener('push', (e) => {
  let m = {};
  try { m = e.data ? e.data.json() : {}; } catch { m = { title: e.data ? e.data.text() : 'Train alarm' }; }
  // Its last one: tell any open pages, so the bell on the map goes.
  const tell = m.done && m.alarm
    ? self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((ws) => ws.forEach((w) => w.postMessage({ type: 'alarm-done', alarm: m.alarm })))
    : Promise.resolve();
  e.waitUntil(tell.then(() => self.registration.showNotification(m.title || 'Train alarm', {
    body: m.body || '',
    // One notification per alarm, replaced as the train gets closer. The stages
    // (20/15/10/5 min, due, arrived, left) buzz; the updates in between are quiet.
    tag: m.alarm ? `alarm-${m.alarm}` : undefined,
    renotify: !!m.alarm && !m.quiet,
    silent: !!m.quiet,
    requireInteraction: m.stage === 'due',
    icon: '/trains/icons/icon-192.png',
    badge: '/trains/icons/icon-192.png',
    data: { url: m.train ? `/trains?train=${encodeURIComponent(m.train)}` : '/trains' },
  })));
});

// Tapping one opens the map on that train (reusing an open window if there is one).
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/trains', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = wins.find((w) => new URL(w.url).pathname.startsWith('/trains'));
    if (open) { await open.focus(); return open.navigate(url).catch(() => {}); }
    return self.clients.openWindow(url);
  })());
});
