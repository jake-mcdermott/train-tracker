// Lets browsers install the map as an app. Live train data always comes from
// the network; the page itself falls back to the last copy when offline.
const PAGE = 'tt-page-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || req.mode !== 'navigate') return; // everything else: straight to the network
  e.respondWith(
    fetch(req)
      .then((res) => {
        const copy = res.clone();
        caches.open(PAGE).then((c) => c.put('/trains/', copy));
        return res;
      })
      .catch(() => caches.match('/trains/').then((r) => r || Response.error())),
  );
});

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
