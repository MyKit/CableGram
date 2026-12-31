/* Shows notifications and opens the right screen when one is tapped. It keeps no copies of pages, so nobody sees an old version. */
'use strict';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => {
  let d = {}; try { d = e.data.json(); } catch { /* shown without details */ }
  e.waitUntil((async () => {
    await self.registration.showNotification(d.title || 'CableGram', { body: d.body || 'Something new is waiting for you.', tag: d.tag, renotify: !!d.tag, ...(d.request ? { actions: [{ action: 'approve', title: 'Approve' }, { action: 'reject', title: 'Reject' }] } : {}), icon: '/icon-192.png', badge: '/badge.png', data: { path: d.path, request: d.request, from: d.from } });
    if (self.navigator.setAppBadge) await self.navigator.setAppBadge().catch(() => {});
  })());
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const d = e.notification.data || {};
  if (d.request && (e.action === 'approve' || e.action === 'reject')) return e.waitUntil(decide(d, e.action));
  return e.waitUntil(open(d));
});
/** Approve or reject without opening the app. Uses this device's own sign-in; if that has ended, the app opens instead. */
async function decide(d, action) {
  const res = await fetch(`/api/requests/${encodeURIComponent(d.request)}/decide`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-requested-with': 'cablegram' }, body: JSON.stringify({ action }) }).catch(() => null);
  const say = (body, path) => self.registration.showNotification(action === 'approve' ? 'Approved' : 'Rejected', { body, tag: 'decided', icon: '/icon-192.png', badge: '/badge.png', data: { path } });
  if (res && res.ok) return say(action === 'approve' ? `You and @${d.from} can write to each other now.` : `@${d.from} can ask again after 30 days.`, action === 'approve' ? `/app#/chats/${encodeURIComponent(d.from)}` : '/app#/requests');
  return self.registration.showNotification('That did not work', { body: res && res.status === 409 ? 'This request was already decided.' : 'Tap to open your requests.', tag: 'decided', icon: '/icon-192.png', badge: '/badge.png', data: { path: '/app#/requests' } });
}
async function open(d) {
  const path = String(d.path || ''), url = new URL(path.startsWith('/app') ? path : '/app', self.location.origin).href;
  const tab = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).find((c) => new URL(c.url).pathname === '/app');
  if (tab) { await tab.focus(); return tab.navigate ? tab.navigate(url) : undefined; }
  return self.clients.openWindow(url);
}
