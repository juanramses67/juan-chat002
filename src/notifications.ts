import { deleteToken, getMessaging, getToken, isSupported, onMessage } from 'firebase/messaging'
import { deleteDoc, doc, serverTimestamp, setDoc } from 'firebase/firestore'
import { auth, db, firebaseApp } from './firebase'

const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY
const pushApiUrl = import.meta.env.VITE_PUSH_API_URL

let foregroundListener: (() => void) | null = null
let activeMessaging: Awaited<ReturnType<typeof getSupportedMessaging>> | null = null

async function getSupportedMessaging() {
  if (!(await isSupported())) throw new Error('Este navegador no admite notificaciones push de Firebase.')
  return getMessaging(firebaseApp)
}

function requirePushConfiguration(): void {
  if (!vapidKey) throw new Error('Configura VITE_FIREBASE_VAPID_KEY para activar notificaciones.')
  if (!pushApiUrl) throw new Error('Configura VITE_PUSH_API_URL para activar notificaciones.')
  if (!('serviceWorker' in navigator) || !('Notification' in window)) {
    throw new Error('Este navegador no admite notificaciones web.')
  }
}

async function registerMessagingWorker(): Promise<ServiceWorkerRegistration> {
  const workerUrl = new URL('/firebase-messaging-sw.js', window.location.origin)
  for (const [key, value] of Object.entries(firebaseApp.options)) {
    if (typeof value === 'string') workerUrl.searchParams.set(key, value)
  }
  return navigator.serviceWorker.register(workerUrl, { scope: '/' })
}

async function currentRegistrationToken(messaging: Awaited<ReturnType<typeof getSupportedMessaging>>): Promise<string> {
  const permission = Notification.permission === 'default'
    ? await Notification.requestPermission()
    : Notification.permission
  if (permission !== 'granted') throw new Error('Permite las notificaciones en el navegador para recibir mensajes y llamadas.')
  const registration = await registerMessagingWorker()
  const token = await getToken(messaging, { vapidKey, serviceWorkerRegistration: registration })
  if (!token) throw new Error('Firebase no pudo registrar este dispositivo para recibir notificaciones.')
  return token
}

async function tokenDocumentId(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function enableNotifications(onNotification: (title: string, body: string) => void): Promise<void> {
  requirePushConfiguration()
  const uid = auth.currentUser?.uid
  if (!uid) throw new Error('Inicia sesión para activar notificaciones.')
  const permission = Notification.permission === 'default'
    ? await Notification.requestPermission()
    : Notification.permission
  if (permission !== 'granted') throw new Error('Permite las notificaciones en el navegador para recibir mensajes y llamadas.')

  const messaging = await getSupportedMessaging()
  const token = await currentRegistrationToken(messaging)
  await setDoc(doc(db, 'users', uid, 'notificationTokens', await tokenDocumentId(token)), {
    token,
    updatedAt: serverTimestamp(),
  })

  foregroundListener?.()
  foregroundListener = onMessage(messaging, (payload) => {
    const title = payload.data?.title || 'Firechat'
    const body = payload.data?.body || 'Tienes una nueva notificación.'
    onNotification(title, body)
  })
  activeMessaging = messaging
}

export async function disableNotifications(): Promise<void> {
  foregroundListener?.()
  foregroundListener = null
  const uid = auth.currentUser?.uid
  if (!uid || typeof Notification === 'undefined' || Notification.permission !== 'granted' || !vapidKey) {
    activeMessaging = null
    return
  }
  const messaging = activeMessaging ?? await getSupportedMessaging()
  const token = await currentRegistrationToken(messaging)
  await deleteDoc(doc(db, 'users', uid, 'notificationTokens', await tokenDocumentId(token)))
  await deleteToken(messaging)
  activeMessaging = null
}

export async function sendMessageNotification(roomId: string, messageId: string): Promise<void> {
  await postNotification('/api/notify/message', { roomId, messageId })
}

export async function sendCallNotification(callId: string): Promise<void> {
  await postNotification('/api/notify/call', { callId })
}

async function postNotification(path: string, body: Record<string, string>): Promise<void> {
  if (!pushApiUrl) throw new Error('Configura VITE_PUSH_API_URL para enviar notificaciones.')
  const token = await auth.currentUser?.getIdToken()
  if (!token) throw new Error('Inicia sesión para enviar notificaciones.')

  let response: Response
  try {
    response = await fetch(`${pushApiUrl.replace(/\/$/, '')}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  } catch {
    throw new Error('No se pudo contactar al servicio de notificaciones.')
  }
  if (!response.ok) {
    let detail = ''
    try {
      const result: unknown = await response.json()
      if (result && typeof result === 'object' && 'error' in result && typeof result.error === 'string') {
        detail = ` ${result.error}`
      }
    } catch {
      detail = ''
    }
    throw new Error(`El servicio de notificaciones respondió HTTP ${response.status}.${detail}`)
  }
}
