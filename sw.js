const CACHE_NAME = 'sbryms-finance-v123';
const CALL_STATE_CACHE = 'sbryms-call-state-v1';
const urlsToCache = [
  '/',
  '/index.html',
  '/login.html',
  '/FACE%20APP.html',
  '/dashboard.html',
  '/personal-dashboard.html',
  '/team-meet.html',
  '/sbryms-smart-ai.html',
  '/team-meet-chat.html',
  '/team-meet-call.html',
  '/settings.html',
  '/community.html',
  '/income.html',
  '/expense.html',
  '/loans.html',
  '/donation.html',
  '/project.html',
  '/profile.html',
  '/deposit.html',
  '/payment-gateway.html',
  '/security.html',
  '/profile-rank.html',
  '/note-plan.html',
  '/assets/app-icon.svg',
  '/assets/smart-ai-logo.png',
  '/assets/page-loader.js',
  '/assets/page-loader-mark.svg',
  '/note-plan.html',
  '/notifications.html',
  '/approval-requests.html',
  '/manifest.json',
  '/assets/app-icon-192.png',
  '/assets/bg.css',
  '/assets/device-sessions.js',
  '/assets/call-ringtone-correction.js',
  '/assets/web-dashboard.css',
  '/assets/web-dashboard.js',
  '/assets/web-category-menu.css',
  '/assets/web-category-menu.js',
  '/assets/members-page.css',
  '/assets/web-loans.css',
  '/assets/web-leaderboard.css',
  '/assets/rating-score.js',
  '/assets/shared-notes.css',
  '/assets/push-notifications.js',
  '/assets/app-notification.m4a'
];

function callStateCacheKey(callId) {
  return new URL(`/__sbryms_call_state__/${encodeURIComponent(callId)}`, self.location.origin);
}

async function rememberCallState(callId) {
  const cache = await caches.open(CALL_STATE_CACHE);
  const keys = await cache.keys();
  if (keys.length >= 100) await cache.delete(keys[0]);
  await cache.put(callStateCacheKey(callId), new Response('closed'));
}

async function wasCallClosed(callId) {
  const cache = await caches.open(CALL_STATE_CACHE);
  return Boolean(await cache.match(callStateCacheKey(callId)));
}

self.addEventListener('install', event => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache =>
      Promise.all(urlsToCache.map(async url => {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);
        try {
          const response = await fetch(url, { signal: controller.signal });
          if (response.ok) await cache.put(url, response);
        } catch (error) {
          console.warn(`Could not precache ${url}:`, error);
        } finally {
          clearTimeout(timeoutId);
        }
      }))
    )
  );
});

self.addEventListener('push', event => {
  if (!event.data) return;
  let payload;
  try {
    payload = event.data.json();
  } catch (error) {
    console.error('Received an unreadable push payload:', error);
    return;
  }
  const data = payload.data || payload;
  const notification = payload.notification || {};
  if (data.type === 'call_state' && data.callId) {
    event.waitUntil((async () => {
      await rememberCallState(data.callId);
      const notifications = await self.registration.getNotifications({
        tag: `sbryms-call-${data.callId}`
      });
      notifications.forEach(item => item.close());
    })());
    return;
  }
  const isCall = data.type === 'team_call';
  const callId = data.callId || '';
  const eventId = data.messageId || data.appNotificationId || data.id || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const title = isCall
    ? (notification.title || data.callerName || data.title || 'Incoming call')
    : (data.senderName || data.title || notification.title || 'SBRYMS Finance');
  const senderPhoto = !isCall && typeof data.senderPhoto === 'string'
    && data.senderPhoto.startsWith('https://')
    ? data.senderPhoto
    : '';
  const options = {
    body: notification.body || data.body || 'You have a new message or call.',
    icon: senderPhoto || '/assets/app-icon-192.png',
    image: senderPhoto || undefined,
    badge: '/assets/app-icon-192.png',
    tag: isCall && callId
      ? `sbryms-call-${callId}`
      : (data.type === 'message'
        ? `sbryms-message-${data.chat || eventId}`
        : (notification.tag || `sbryms-${data.type || 'notification'}-${eventId}`)),
    requireInteraction: isCall,
    renotify: isCall,
    vibrate: isCall ? [0, 500, 250, 500] : [0, 150],
    actions: isCall
      ? [{ action: 'answer', title: 'Answer' }, { action: 'decline', title: 'Decline' }]
      : [{ action: 'open', title: data.type === 'app' ? 'Open notifications' : 'Open chat' }],
    data: {
      url: data.url || notification.url || '/team-meet.html',
      answerUrl: data.answerUrl || '',
      chatUrl: data.chatUrl || data.url || ''
    }
  };
  event.waitUntil((async () => {
    if (isCall && callId && await wasCallClosed(callId)) return;
    await self.registration.showNotification(title, options);
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const notificationData = event.notification.data;
  const requestedPath = event.action === 'answer' || event.action === 'decline'
    ? notificationData && notificationData.answerUrl
    : event.action === 'message'
      ? notificationData && notificationData.chatUrl
    : notificationData && notificationData.url;
  const targetUrl = new URL(
    typeof requestedPath === 'string' && requestedPath.startsWith('/')
      ? requestedPath
      : '/team-meet.html',
    self.location.origin
  );
  if (targetUrl.origin !== self.location.origin) {
    targetUrl.pathname = '/team-meet.html';
    targetUrl.search = '';
  }
  if (event.action === 'decline') targetUrl.searchParams.set('action', 'decline');
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (client.url.startsWith(self.location.origin) && 'focus' in client) {
        await client.focus();
        if ('navigate' in client) await client.navigate(targetUrl.href);
        return;
      }
    }
    await self.clients.openWindow(targetUrl.href);
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      const cacheNames = await caches.keys();
      await Promise.all(
        cacheNames
          .filter(name => name !== CACHE_NAME && name !== CALL_STATE_CACHE)
          .map(name => caches.delete(name))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);

  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  if (request.mode === 'navigate' && url.pathname === '/assets/login.html') {
    event.respondWith(Response.redirect(new URL('/login.html', self.location.origin).href, 302));
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    event.respondWith(fetch(request));
    return;
  }

  if (request.mode === 'navigate' || request.destination === 'document') {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);
    const refresh = fetch(request, { signal: controller.signal })
      .then(async response => {
        if (response.ok) {
          const cache = await caches.open(CACHE_NAME);
          await cache.put(request, response.clone());
        }
        return response;
      })
      .finally(() => clearTimeout(timeoutId));
    event.waitUntil(refresh.then(() => undefined).catch(() => undefined));
    event.respondWith((async () => {
      const cached = await caches.match(request, { ignoreSearch: true });
      if (cached) return cached;
      try {
        return await refresh;
      } catch (error) {
        if (cached) return cached;
        if (url.pathname === '/' || url.pathname === '/index.html') {
          const fallback = await caches.match('/index.html');
          if (fallback) return fallback;
        }
        if (url.pathname === '/login.html') {
          const fallback = await caches.match('/login.html');
          if (fallback) return fallback;
        }
        if (url.pathname === '/FACE%20APP.html') {
          const fallback = await caches.match('/FACE%20APP.html');
          if (fallback) return fallback;
        }
        return new Response(
          '<!doctype html><html lang="bn"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline</title><body><h1>ইন্টারনেট সংযোগ নেই</h1><p>এই পেজটি আগে খোলা হয়নি। সংযোগ ফিরে এলে আবার চেষ্টা করুন।</p></body></html>',
          { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const cached = await caches.match(request);
    if (cached) return cached;

    const response = await fetch(request);
    if (response.ok && response.type === 'basic') {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(request, response.clone());
    }
    return response;
  })());
});
