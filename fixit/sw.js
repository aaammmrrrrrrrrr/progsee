/* ===================================================================
   فيكس إت — sw.js  (Service Worker)
   وظيفتين: (1) يخلي التطبيق قابل للتثبيت على الشاشة الرئيسية،
   (2) يستقبل إشعارات Web Push ويعرضها ويفتح التطبيق لما تتضغط.

   الملف ده لازم يفضل في جذر الموقع (نفس مكان index.html).
   =================================================================== */

const DEFAULT_TITLE = 'فيكس إت';
const DEFAULT_ICON = 'app-icon-192.png';

// نستلم التحديثات على طول بدل ما نستنى كل التابات تتقفل.
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// ---------- استقبال الإشعار ----------
self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch (error) {
      data = { body: event.data.text() };
    }
  }
  if (!data || typeof data !== 'object') data = {};

  const title = data.title || DEFAULT_TITLE;
  const options = {
    body: data.body || '',
    icon: data.icon || DEFAULT_ICON,
    badge: data.badge || DEFAULT_ICON,
    lang: 'ar',
    dir: 'rtl',
    tag: data.tag || 'fixit-order',
    renotify: true,
    requireInteraction: false,
    vibrate: [80, 40, 80],
    data: {
      url: data.url || '/',
      orderId: data.orderId || null,
    },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

// ---------- الضغط على الإشعار ----------
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const target = new URL(
    (event.notification.data && event.notification.data.url) || '/',
    self.location.origin,
  ).href;

  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (client.url.startsWith(self.location.origin)) {
        try {
          await client.focus();
          if ('navigate' in client) await client.navigate(target);
        } catch (error) {
          // لو مقدرناش نتحكم في التاب، بنفتح واحد جديد تحت.
        }
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});

// ---------- المتصفح غيّر الاشتراك لوحده ----------
// بيبعت للتاب المفتوح عشان يحفظ الاشتراك الجديد في الداتابيز.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      const oldOptions = event.oldSubscription && event.oldSubscription.options;
      const subscription = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: oldOptions ? oldOptions.applicationServerKey : undefined,
      });
      const json = subscription.toJSON ? subscription.toJSON() : subscription;
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) {
        client.postMessage({ type: 'push-subscription-changed', subscription: json });
      }
    } catch (error) {
      // مش هنعمل حاجة: التطبيق هيحاول تاني في أول فتحة.
    }
  })());
});

self.addEventListener('fetch', () => {});
