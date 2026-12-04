(function () {
  let nativePlatform = false;
  let nativePush = null;
  let nativeReady = Promise.resolve();
  let registrationWaiter = null;
  let registrationListenersAttached = false;
  let foregroundMessageListenerAttached = false;
  let nativeRegistrationPromise = null;

  function getApiBase() {
    return nativePlatform
      ? 'https://sbryms.vercel.app'
      : window.location.origin;
  }

  function loadNativeCapacitorRuntime() {
    if (window.Capacitor || window.location.protocol !== 'http:'
      || window.location.hostname !== 'localhost' || window.location.port) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/assets/vendor/capacitor-core/capacitor.js';
      script.onload = resolve;
      script.onerror = () => reject(new Error('Android app runtime could not be loaded.'));
      document.head.appendChild(script);
    });
  }

  async function getCurrentUser() {
    if (!window.firebase || !firebase.auth) {
      throw new Error('Firebase sign-in is not ready.');
    }
    const user = firebase.auth().currentUser;
    if (!user) throw new Error('Please sign in before enabling notifications.');
    return user;
  }

  async function uploadProfilePhotoDataUrl(photoDataUrl, user) {
    const cacheKey = `profilePhotoCloudinary_${user.uid}`;
    const cachedPhoto = localStorage.getItem(cacheKey);
    if (cachedPhoto && cachedPhoto.startsWith('https://')) return cachedPhoto;

    const signature = await apiRequest('/api/cloudinary-signature', { purpose: 'profile-photo' });
    const formData = new FormData();
    formData.append('file', photoDataUrl);
    formData.append('api_key', signature.apiKey);
    formData.append('timestamp', String(signature.timestamp));
    formData.append('folder', signature.folder);
    formData.append('signature', signature.signature);
    const response = await fetch(
      `https://api.cloudinary.com/v1_1/${encodeURIComponent(signature.cloudName)}/image/upload`,
      { method: 'POST', body: formData }
    );
    const uploaded = await response.json();
    if (!response.ok || typeof uploaded.secure_url !== 'string'
      || !uploaded.secure_url.startsWith('https://')) {
      throw new Error(uploaded.error && uploaded.error.message
        ? uploaded.error.message
        : 'Profile photo upload failed.');
    }

    localStorage.setItem(cacheKey, uploaded.secure_url);
    if (window.firebase && firebase.firestore) {
      await firebase.firestore().collection('users').doc(user.uid)
        .set({ photo: uploaded.secure_url }, { merge: true });
    }
    return uploaded.secure_url;
  }

  async function prepareProfilePhoto(photo) {
    if (typeof photo !== 'string') return '';
    if (/^data:image\/(jpeg|png|webp);base64,/i.test(photo)) {
      return uploadProfilePhotoDataUrl(photo, await getCurrentUser());
    }
    return photo.startsWith('https://') ? photo.slice(0, 1500) : '';
  }

  async function apiRequest(path, payload) {
    await nativeReady;
    const user = await getCurrentUser();
    const response = await fetch(`${getApiBase()}${path}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${await user.getIdToken()}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Push notification request failed.');
    return result;
  }

  async function loadMessagingSdk() {
    if (firebase.messaging) return;
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js';
      script.onload = resolve;
      script.onerror = () => reject(new Error('Firebase Messaging could not be loaded.'));
      document.head.appendChild(script);
    });
  }

  async function showWebNotification(payload) {
    const data = payload.data || {};
    const notification = payload.notification || {};
    if (data.type === 'call_state' && data.callId) {
      const callStateCache = await caches.open('sbryms-call-state-v1');
      const stateKey = new URL(
        `/__sbryms_call_state__/${encodeURIComponent(data.callId)}`,
        window.location.origin
      );
      await callStateCache.put(stateKey, new Response('closed'));
      const registration = await navigator.serviceWorker.ready;
      const notifications = await registration.getNotifications({
        tag: `sbryms-call-${data.callId}`
      });
      notifications.forEach(item => item.close());
      return;
    }
    const isCall = data.type === 'team_call';
    const callId = data.callId || '';
    if (isCall && callId) {
      const callStateCache = await caches.open('sbryms-call-state-v1');
      const stateKey = new URL(
        `/__sbryms_call_state__/${encodeURIComponent(callId)}`,
        window.location.origin
      );
      if (await callStateCache.match(stateKey)) return;
    }
    const title = isCall
      ? (notification.title || data.callerName || data.title || 'Incoming call')
      : (data.senderName || data.title || notification.title || 'SBRYMS Finance');
    const body = notification.body || data.body || 'You have a new message or call.';
    const url = data.url || notification.url || '/team-meet.html';
    const answerUrl = data.answerUrl || '';
    const eventId = data.messageId || data.appNotificationId || data.id || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const senderPhoto = !isCall && typeof data.senderPhoto === 'string'
      && data.senderPhoto.startsWith('https://')
      ? data.senderPhoto
      : '';
    if (isCall && String(data.groupCall) === 'true'
      && window.location.pathname === '/team-meet.html'
      && document.visibilityState === 'visible') return;
    const registration = await navigator.serviceWorker.ready;
    await registration.showNotification(title, {
      body,
      icon: senderPhoto || '/assets/app-icon-192.png',
      image: senderPhoto || undefined,
      badge: '/assets/app-icon-192.png',
      tag: isCall && callId
        ? `sbryms-call-${callId}`
        : (data.type === 'message'
          ? `sbryms-message-${data.chat || eventId}`
          : `sbryms-${data.type || 'notification'}-${eventId}`),
      requireInteraction: isCall,
      renotify: isCall,
      vibrate: isCall ? [0, 500, 250, 500] : [0, 150],
      actions: isCall
        ? [{ action: 'answer', title: 'Answer' }, { action: 'dismiss', title: 'Dismiss' }]
        : [{ action: 'open', title: data.type === 'app' ? 'Open notifications' : 'Open chat' }],
      data: { url, answerUrl, chatUrl: data.chatUrl || url }
    });
  }

  async function registerWebToken() {
    if (!('Notification' in window) || !('serviceWorker' in navigator)) {
      throw new Error('This browser does not support web push notifications.');
    }
    if (Notification.permission === 'denied') {
      throw new Error('Notifications are blocked for this site. Open the browser site settings, allow Notifications, reload, then enable again.');
    }
    if (Notification.permission !== 'granted') {
      throw new Error('Allow notification permission, then enable alerts again.');
    }
    await loadMessagingSdk();
    if (!await firebase.messaging.isSupported()) {
      throw new Error('This browser does not support Firebase web push.');
    }
    const configResponse = await fetch(`${getApiBase()}/api/push-config`, { cache: 'no-store' });
    const config = await configResponse.json();
    if (!configResponse.ok || !config.vapidKey) {
      throw new Error(config.error || 'Web push is not configured on the server.');
    }
    const worker = await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
    await worker.update();
    await navigator.serviceWorker.ready;
    const messaging = firebase.messaging();
    if (!foregroundMessageListenerAttached) {
      messaging.onMessage(payload => {
        showWebNotification(payload).catch(error => {
          console.error('Could not show the foreground push notification:', error);
        });
      });
      foregroundMessageListenerAttached = true;
    }
    const token = await messaging.getToken({
      vapidKey: config.vapidKey,
      serviceWorkerRegistration: worker
    });
    if (!token) throw new Error('Firebase did not return a browser push token.');
    const previousToken = localStorage.getItem('webPushToken');
    if (previousToken && previousToken !== token) {
      await apiRequest('/api/register-push-token', {
        token: previousToken,
        platform: 'web',
        action: 'remove'
      });
    }
    await apiRequest('/api/register-push-token', { token, platform: 'web' });
    localStorage.setItem('webPushToken', token);
  }

  async function attachNativeListeners() {
    if (!nativePlatform || registrationListenersAttached) return;
    const module = await import('./vendor/capacitor-push/index.js');
    nativePush = module.PushNotifications;
    await nativePush.addListener('registration', async token => {
      try {
        const previousToken = localStorage.getItem('nativePushToken');
        if (previousToken && previousToken !== token.value) {
          await apiRequest('/api/register-push-token', {
            token: previousToken,
            platform: 'android',
            action: 'remove'
          });
        }
        await apiRequest('/api/register-push-token', {
          token: token.value,
          platform: 'android'
        });
        localStorage.setItem('nativePushToken', token.value);
        if (registrationWaiter) registrationWaiter.resolve();
      } catch (error) {
        if (registrationWaiter) registrationWaiter.reject(error);
        else console.error('Could not save Android push token:', error);
      }
    });
    await nativePush.addListener('registrationError', error => {
      if (registrationWaiter) registrationWaiter.reject(new Error(error.error || 'Android push registration failed.'));
      else console.error('Android push registration failed:', error);
    });
    await nativePush.addListener('pushNotificationActionPerformed', event => {
      const notificationData = event.notification && event.notification.data;
      const target = notificationData && notificationData.url;
      if (typeof target === 'string' && target.startsWith('/')) {
        window.location.href = target;
      } else if (typeof target === 'string' && /^team-meet(?:-chat)?\.html(?:\?|$)/.test(target)) {
        window.location.href = target;
      }
    });
    registrationListenersAttached = true;
  }

  async function requestNativeNotificationPermission() {
    if (window.sbrymsEnsureNotificationPermission) {
      return window.sbrymsEnsureNotificationPermission();
    }
    if (window.__sbrymsNotificationPermissionPromise) {
      return window.__sbrymsNotificationPermissionPromise;
    }
    window.__sbrymsNotificationPermissionPromise = nativePush.checkPermissions()
      .then(permission => permission.receive === 'granted'
        ? permission
        : nativePush.requestPermissions())
      .then(permission => {
        if (permission.receive !== 'granted') {
          throw new Error('Android notification permission was not granted.');
        }
        return permission;
      })
      .finally(() => {
        window.__sbrymsNotificationPermissionPromise = null;
      });
    return window.__sbrymsNotificationPermissionPromise;
  }

  function requestNotificationPermission() {
    const capacitor = window.Capacitor;
    const isNative = nativePlatform || Boolean(
      capacitor && typeof capacitor.isNativePlatform === 'function' && capacitor.isNativePlatform()
    );
    if (isNative) {
      return nativeReady.then(requestNativeNotificationPermission);
    }
    if (!('Notification' in window)) {
      return Promise.reject(new Error('This browser does not support notification permissions.'));
    }
    if (Notification.permission === 'denied') {
      return Promise.reject(new Error('Notifications are blocked for this site. Open browser site settings and allow Notifications.'));
    }
    if (Notification.permission === 'granted') return Promise.resolve('granted');
    return Notification.requestPermission().then(permission => {
      if (permission !== 'granted') throw new Error('Notification permission was not granted.');
      return permission;
    });
  }

  async function registerNativeToken() {
    if (nativeRegistrationPromise) return nativeRegistrationPromise;
    let registrationTimeout;
    const registration = new Promise((resolve, reject) => {
      registrationTimeout = setTimeout(() => {
        registrationWaiter = null;
        reject(new Error('Android push registration timed out.'));
      }, 20000);
      registrationWaiter = {
        resolve: () => { clearTimeout(registrationTimeout); registrationWaiter = null; resolve(); },
        reject: error => { clearTimeout(registrationTimeout); registrationWaiter = null; reject(error); }
      };
    });
    nativeRegistrationPromise = Promise.resolve().then(async () => {
      await nativePush.register();
      await registration;
    }).catch(error => {
      if (registrationWaiter) {
        clearTimeout(registrationTimeout);
        registrationWaiter = null;
      }
      throw error;
    }).finally(() => {
      nativeRegistrationPromise = null;
    });
    return nativeRegistrationPromise;
  }

  async function enable() {
    const capacitor = window.Capacitor;
    const isNative = nativePlatform || Boolean(
      capacitor && typeof capacitor.isNativePlatform === 'function' && capacitor.isNativePlatform()
    );
    const permissionRequest = isNative ? null : requestNotificationPermission();
    await nativeReady;
    await getCurrentUser();
    if (!nativePlatform) {
      await permissionRequest;
      await registerWebToken();
      localStorage.setItem('browserNotificationsEnabled', 'true');
      window.dispatchEvent(new Event('sbrymsPushStatusChange'));
      return;
    }
    await requestNativeNotificationPermission();
    await registerNativeToken();
    localStorage.setItem('browserNotificationsEnabled', 'true');
    window.dispatchEvent(new Event('sbrymsPushStatusChange'));
  }

  async function disable() {
    await nativeReady;
    await getCurrentUser();
    if (nativePlatform) {
      const token = localStorage.getItem('nativePushToken');
      if (token) {
        await apiRequest('/api/register-push-token', {
          token,
          platform: 'android',
          action: 'remove'
        });
        localStorage.removeItem('nativePushToken');
      }
      await nativePush.unregister();
      localStorage.setItem('browserNotificationsEnabled', 'false');
      window.dispatchEvent(new Event('sbrymsPushStatusChange'));
      return;
    }
    if (!('serviceWorker' in navigator) || !('Notification' in window)
      || Notification.permission !== 'granted') return;
    await loadMessagingSdk();
    if (!firebase.messaging) return;
    const token = localStorage.getItem('webPushToken');
    if (token) {
      await apiRequest('/api/register-push-token', { token, platform: 'web', action: 'remove' });
      localStorage.removeItem('webPushToken');
    }
    const messaging = firebase.messaging();
    await messaging.deleteToken();
    localStorage.setItem('browserNotificationsEnabled', 'false');
    window.dispatchEvent(new Event('sbrymsPushStatusChange'));
  }

  async function getStatus() {
    await nativeReady;
    if (nativePlatform) {
      const permission = await nativePush.checkPermissions();
      return {
        platform: 'android',
        permission: permission.receive,
        enabled: permission.receive === 'granted' && Boolean(localStorage.getItem('nativePushToken'))
      };
    }
    const permission = 'Notification' in window ? Notification.permission : 'unsupported';
    return {
      platform: 'web',
      permission,
      enabled: permission === 'granted' && Boolean(localStorage.getItem('webPushToken'))
    };
  }

  async function send(payload) {
    const notificationPayload = { ...payload };
    if (typeof notificationPayload.senderPhoto === 'string'
      && notificationPayload.senderPhoto.startsWith('data:image/')) {
      try {
        notificationPayload.senderPhoto = await prepareProfilePhoto(notificationPayload.senderPhoto);
      } catch (error) {
        console.error('Could not prepare the sender photo for push:', error);
        delete notificationPayload.senderPhoto;
      }
    } else if (typeof notificationPayload.senderPhoto !== 'string'
      || !notificationPayload.senderPhoto.startsWith('https://')) {
      delete notificationPayload.senderPhoto;
    }
    return apiRequest('/api/send-push', notificationPayload);
  }

  function showNotificationOptIn(user) {
    if (!user || localStorage.getItem('browserNotificationsEnabled') !== null
      || document.getElementById('sbryms-push-opt-in')) return;
    const overlay = document.createElement('div');
    overlay.id = 'sbryms-push-opt-in';
    overlay.setAttribute('role', 'presentation');
    overlay.innerHTML = `
      <section role="dialog" aria-modal="true" aria-labelledby="sbryms-push-title">
        <h2 id="sbryms-push-title">Turn on notifications?</h2>
        <p>Get message, call, and important SBRYMS app alerts on this device.</p>
        <p id="sbryms-push-error" role="status" hidden></p>
        <div>
          <button type="button" data-push-enable>Enable notifications</button>
          <button type="button" data-push-later>Not now</button>
        </div>
      </section>
    `;
    const style = document.createElement('style');
    style.textContent = `
      #sbryms-push-opt-in { position: fixed; inset: 0; z-index: 2147483000; display: grid; place-items: center; padding: 18px; background: rgba(3, 10, 24, .46); -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px); }
      #sbryms-push-opt-in section { width: min(100%, 420px); padding: 24px; border: 1px solid rgba(255,255,255,.22); border-radius: 18px; color: #eef3ff; background: linear-gradient(145deg, rgba(255,255,255,.16), rgba(255,255,255,.065)); box-shadow: inset 0 1px 0 rgba(255,255,255,.18), 0 18px 60px rgba(0,0,0,.42); -webkit-backdrop-filter: blur(24px) saturate(145%); backdrop-filter: blur(24px) saturate(145%); font: 15px/1.5 "Segoe UI", Arial, sans-serif; }
      #sbryms-push-opt-in h2 { margin: 0 0 8px; font-size: 21px; text-shadow: 0 1px 12px rgba(0,0,0,.25); }
      #sbryms-push-opt-in p { margin: 0 0 18px; color: rgba(232,239,252,.82); }
      #sbryms-push-opt-in #sbryms-push-error:not([hidden]) { margin: -6px 0 14px; color: #ffc2c2; }
      #sbryms-push-opt-in section > div { display: flex; flex-wrap: wrap; gap: 10px; }
      #sbryms-push-opt-in button { min-height: 42px; padding: 9px 14px; border: 1px solid rgba(255,255,255,.24); border-radius: 12px; color: #eef3ff; background: linear-gradient(145deg, rgba(255,255,255,.16), rgba(255,255,255,.07)); box-shadow: inset 0 1px 0 rgba(255,255,255,.14), 0 6px 16px rgba(0,0,0,.18); -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px); font: inherit; cursor: pointer; }
      #sbryms-push-opt-in [data-push-enable] { border-color: rgba(255,255,255,.32); background: linear-gradient(135deg, rgba(223,20,110,.92), rgba(196,31,126,.88)); }
      #sbryms-push-opt-in button:disabled { opacity: .65; cursor: wait; }
    `;
    document.head.appendChild(style);
    document.body.appendChild(overlay);
    const enableButton = overlay.querySelector('[data-push-enable]');
    const laterButton = overlay.querySelector('[data-push-later]');
    const errorMessage = overlay.querySelector('#sbryms-push-error');
    const dismiss = () => {
      localStorage.setItem('browserNotificationsEnabled', 'false');
      overlay.remove();
      style.remove();
      window.dispatchEvent(new Event('sbrymsPushStatusChange'));
    };
    laterButton.addEventListener('click', dismiss);
    enableButton.addEventListener('click', async () => {
      enableButton.disabled = true;
      laterButton.disabled = true;
      errorMessage.hidden = true;
      try {
        await enable();
        overlay.remove();
        style.remove();
      } catch (error) {
        errorMessage.textContent = error.message || 'Notifications could not be enabled. Please try again.';
        errorMessage.hidden = false;
        laterButton.disabled = false;
      } finally {
        enableButton.disabled = false;
      }
    });
  }

  async function restoreIfEnabled() {
    const preference = localStorage.getItem('browserNotificationsEnabled');
    if (preference !== 'true') {
      if (preference === null) showNotificationOptIn(firebase.auth().currentUser);
      return;
    }
    if (nativePlatform) {
      await nativeReady;
      try {
        const permission = await nativePush.checkPermissions();
        if (permission.receive !== 'granted') {
          window.dispatchEvent(new Event('sbrymsPushStatusChange'));
          return;
        }
        await registerNativeToken();
        localStorage.setItem('browserNotificationsEnabled', 'true');
        window.dispatchEvent(new Event('sbrymsPushStatusChange'));
      } catch (error) {
        if (error.message === 'Android notification permission was not granted.'
          || error.message === 'Android notification permissions are unavailable.') {
          localStorage.setItem('browserNotificationsEnabled', 'false');
        }
        throw error;
      }
      return;
    }
    if ('Notification' in window && Notification.permission === 'granted') {
      await registerWebToken();
      if (preference !== 'true') localStorage.setItem('browserNotificationsEnabled', 'true');
      window.dispatchEvent(new Event('sbrymsPushStatusChange'));
    }
  }

  let lastResumeRegistrationRefresh = 0;
  function refreshPushRegistrationOnResume() {
    if (document.visibilityState === 'hidden'
      || !window.firebase || !firebase.auth || !firebase.auth().currentUser
      || localStorage.getItem('browserNotificationsEnabled') !== 'true'
      || Date.now() - lastResumeRegistrationRefresh < 60000) return;
    lastResumeRegistrationRefresh = Date.now();
    restoreIfEnabled().catch(error => {
      console.error('Could not refresh push registration after app resume:', error);
    });
  }

  window.addEventListener('focus', refreshPushRegistrationOnResume);
  document.addEventListener('visibilitychange', refreshPushRegistrationOnResume);

  nativeReady = (async () => {
    await loadNativeCapacitorRuntime();
    nativePlatform = Boolean(window.Capacitor && window.Capacitor.isNativePlatform());
    if (nativePlatform) await attachNativeListeners();
    if (window.firebase && firebase.auth) {
      firebase.auth().onAuthStateChanged(user => {
        if (user) restoreIfEnabled().catch(error => console.error('Could not restore push registration:', error));
      });
    }
  })();
  nativeReady.catch(error => console.error('Capacitor push setup could not start:', error));

  window.sbrymsPush = {
    enable,
    disable,
    send,
    getStatus,
    prepareProfilePhoto,
    requestNotificationPermission
  };
  window.sbrymsPushReady = nativeReady.then(() => window.sbrymsPush);
  window.sbrymsPushReady.catch(error => {
    console.error('Push notification services could not initialize:', error);
  });
  window.dispatchEvent(new Event('sbrymsPushReady'));
})();
