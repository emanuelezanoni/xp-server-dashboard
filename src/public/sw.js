// Service worker for XP Server Dashboard. It does two things only: lets pages show system notifications
// (Android Chrome requires a worker for that) and brings the dashboard forward when one is clicked.
// No caching, no push subscription, no network interception.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/?open=ai', self.location.origin);
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (target.origin === self.location.origin) {
      const page = pages.find((client) => new URL(client.url).origin === self.location.origin && !new URL(client.url).pathname.startsWith('/gadget'));
      if (page) {
        await page.focus();
        page.postMessage({ type: `open-${target.searchParams.get('open') || 'ai'}` });
        return;
      }
    }
    await self.clients.openWindow(target.href);
  })());
});
