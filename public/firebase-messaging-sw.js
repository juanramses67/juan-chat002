importScripts('https://www.gstatic.com/firebasejs/13.5.1/firebase-app-compat.js')
importScripts('https://www.gstatic.com/firebasejs/13.5.1/firebase-messaging-compat.js')

const firebaseConfig = Object.fromEntries(new URL(self.location.href).searchParams.entries())
firebase.initializeApp(firebaseConfig)

const messaging = firebase.messaging()
messaging.onBackgroundMessage((payload) => {
  const data = payload.data || {}
  self.registration.showNotification(data.title || 'Firechat', {
    body: data.body || 'Tienes una nueva notificación.',
    icon: '/favicon.svg',
    data: { url: data.link || '/' },
  })
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const requestedUrl = event.notification.data && event.notification.data.url
  const target = new URL(requestedUrl || '/', self.location.origin)
  if (target.origin !== self.location.origin) target.href = self.location.origin
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of windows) {
      if (new URL(client.url).origin === self.location.origin) {
        await client.navigate(target.href)
        await client.focus()
        return
      }
    }
    await self.clients.openWindow(target.href)
  })())
})
