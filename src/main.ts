import './style.css'
import { onAuthChange, signInWithApple, signInWithEmail, signInWithGoogle, signOutUser, signUpWithEmail } from './auth'
import { ensureDirectRoom, listenToMessages, sendMessage, sendSticker, STICKERS, type ChatMessage } from './chat'
import { answerCall, hangUp, listenForIncomingCalls, rejectCall, startCall, type CallSession } from './call'
import { disableNotifications, enableNotifications, sendCallNotification, sendMessageNotification } from './notifications'
import {
  addContact,
  ensureUserProfile,
  listenToContacts,
  removeContact,
  type Contact,
} from './contacts'
import type { User } from 'firebase/auth'

const app = document.querySelector<HTMLDivElement>('#app')
if (!app) throw new Error('No se encontró el elemento #app')

app.innerHTML = `
  <header class="topbar">
    <div><span class="eyebrow">VITE + FIREBASE</span><h1>Firechat</h1></div>
    <div class="account"><span id="identity">Desconectado</span><button id="signout" class="secondary" hidden>Cerrar sesión</button></div>
  </header>
  <main>
    <section id="auth-panel" class="panel">
      <h2>Inicia sesión</h2>
      <form id="auth-form" class="auth-form" autocomplete="off">
        <label>Correo electrónico<input id="email" type="email" placeholder="tu@correo.com" autocomplete="off" required /></label>
        <label>Contraseña<input id="password" type="password" autocomplete="current-password" minlength="6" required /></label>
        <div class="button-row"><button type="submit">Entrar</button><button id="register" type="button" class="secondary">Crear cuenta</button></div>
      </form>
      <div class="button-row provider-row"><button id="google" type="button" class="secondary">Continuar con Google</button><button id="apple" type="button" class="secondary">Continuar con Apple</button></div>
      <p class="hint">Apple requiere habilitar el proveedor y configurar el servicio Apple en Firebase Console.</p>
    </section>
    <section id="workspace" class="workspace" hidden>
      <aside class="panel sidebar">
        <h2>Conversación directa</h2>
        <label>UID o correo Gmail<input id="recipient" placeholder="UID o correo Gmail de la otra persona" autocomplete="off" /></label>
        <button id="open-room" type="button">Abrir conversación</button>
        <p id="room-state" class="hint">Selecciona un contacto para empezar.</p>
        <hr />
        <h2>Agregar contacto Gmail</h2>
        <form id="contact-form" class="contact-form">
          <label>Nombre (opcional)<input id="contact-name" maxlength="80" placeholder="Ej. María" autocomplete="off" /></label>
          <label>Correo Gmail<input id="contact-email" type="email" placeholder="ejemplo@gmail.com" autocomplete="email" required /></label>
          <button type="submit">Guardar contacto</button>
        </form>
        <div id="contacts" class="contacts"></div>
        <hr />
        <h2>Llamadas</h2>
        <div class="button-row"><button id="voice-call" type="button" class="secondary" disabled>Audio</button><button id="video-call" type="button" class="secondary" disabled>Video</button></div>
        <div id="incoming"></div>
        <button id="hangup" type="button" class="danger" hidden>Colgar</button>
        <p id="call-state" class="hint" aria-live="polite"></p>
        <h2>Notificaciones</h2>
        <button id="notifications" type="button" class="secondary">Activar notificaciones</button>
        <p class="hint">Recibe avisos de mensajes y llamadas aunque Firechat esté en segundo plano.</p>
        <video id="local-video" autoplay playsinline muted hidden></video>
      </aside>
      <section class="panel chat-panel">
        <div class="chat-heading"><h2>Mensajes</h2><span id="room-label" class="hint">Sin conversación</span></div>
        <div id="messages" class="messages" aria-live="polite"></div>
        <form id="message-form" class="message-form">
          <label class="sr-only" for="message">Mensaje</label>
          <input id="message" maxlength="4000" placeholder="Escribe un mensaje…" autocomplete="off" disabled />
          <button id="stickers-toggle" type="button" class="secondary" disabled aria-expanded="false" aria-controls="stickers">Stickers</button>
          <label class="file-button" for="attachment">Foto, GIF o audio</label>
          <input id="attachment" type="file" accept="image/*,.gif,audio/*" hidden disabled />
          <button id="send" type="submit" disabled>Enviar</button>
        </form>
        <div id="stickers" class="stickers" role="group" aria-label="Elige un sticker" hidden></div>
        <video id="remote-video" autoplay playsinline hidden></video>
        <audio id="remote-audio" autoplay controls hidden></audio>
      </section>
    </section>
    <p id="notice" class="notice" role="status" aria-live="polite"></p>
  </main>`

const byId = <T extends HTMLElement>(id: string) => {
  const element = document.getElementById(id)
  if (!element) throw new Error(`No se encontró #${id}`)
  return element as T
}
const authPanel = byId<HTMLElement>('auth-panel')
const workspace = byId<HTMLElement>('workspace')
const identity = byId<HTMLElement>('identity')
const notice = byId<HTMLElement>('notice')
const authForm = byId<HTMLFormElement>('auth-form')
const emailInput = byId<HTMLInputElement>('email')
const passwordInput = byId<HTMLInputElement>('password')
const recipientInput = byId<HTMLInputElement>('recipient')
const roomState = byId<HTMLElement>('room-state')
const roomLabel = byId<HTMLElement>('room-label')
const messages = byId<HTMLElement>('messages')
const messageInput = byId<HTMLInputElement>('message')
const attachmentInput = byId<HTMLInputElement>('attachment')
const sendButton = byId<HTMLButtonElement>('send')
const incoming = byId<HTMLElement>('incoming')
const callState = byId<HTMLElement>('call-state')
const remoteVideo = byId<HTMLVideoElement>('remote-video')
const remoteAudio = byId<HTMLAudioElement>('remote-audio')
const localVideo = byId<HTMLVideoElement>('local-video')
const notificationsButton = byId<HTMLButtonElement>('notifications')
const stickersPanel = byId<HTMLElement>('stickers')
const stickersToggle = byId<HTMLButtonElement>('stickers-toggle')

let signedInUser: User | null = null
let activeRoomId: string | null = null
let stopMessages: (() => void) | null = null
let stopIncoming: (() => void) | null = null
let stopContacts: (() => void) | null = null
let callSession: CallSession | null = null
let noticeTimer: number | undefined
let notificationsEnabled = false

function showNotice(message: string, isError = false): void {
  notice.textContent = message
  notice.classList.toggle('error', isError)
  window.clearTimeout(noticeTimer)
  noticeTimer = window.setTimeout(() => { notice.textContent = '' }, 7000)
}

function readableError(error: unknown): string {
  return error instanceof Error ? error.message : 'Ocurrió un error inesperado.'
}

function showPushNotification(title: string, body: string): void {
  showNotice(`${title}: ${body}`)
  void navigator.serviceWorker.ready.then((registration) =>
    registration.showNotification(title, { body, icon: '/favicon.svg' }),
  ).catch((error: unknown) => showNotice(readableError(error), true))
}

function setChatEnabled(enabled: boolean): void {
  messageInput.disabled = !enabled
  attachmentInput.disabled = !enabled
  sendButton.disabled = !enabled
  stickersToggle.disabled = !enabled
  byId<HTMLButtonElement>('voice-call').disabled = !enabled
  byId<HTMLButtonElement>('video-call').disabled = !enabled
}

function renderContacts(items: Contact[]): void {
  const contacts = byId<HTMLElement>('contacts')
  contacts.replaceChildren()
  if (!items.length) {
    const empty = document.createElement('p')
    empty.className = 'hint'
    empty.textContent = 'Todavía no tienes contactos guardados.'
    contacts.append(empty)
    return
  }

  for (const contact of items) {
    const row = document.createElement('article')
    row.className = 'contact'
    const details = document.createElement('div')
    const title = document.createElement('strong')
    title.textContent = contact.name || contact.email
    const email = document.createElement('span')
    email.textContent = contact.email
    details.append(title, email)

    const actions = document.createElement('div')
    actions.className = 'contact-actions'
    const openButton = document.createElement('button')
    openButton.textContent = 'Abrir'
    openButton.type = 'button'
    openButton.disabled = !contact.uid
    openButton.title = contact.uid ? 'Abrir conversación' : 'Esta cuenta aún no tiene perfil en Firechat'
    openButton.addEventListener('click', () => {
      if (!contact.uid) return
      recipientInput.value = contact.uid
      byId<HTMLButtonElement>('open-room').click()
    })
    const removeButton = document.createElement('button')
    removeButton.textContent = 'Eliminar'
    removeButton.type = 'button'
    removeButton.className = 'secondary'
    removeButton.addEventListener('click', () => void runAction(() => removeContact(contact.id)))
    actions.append(openButton, removeButton)
    row.append(details, actions)
    contacts.append(row)
  }
}

function renderMessage(message: ChatMessage): void {
  const item = document.createElement('article')
  item.className = `message${message.senderId === signedInUser?.uid ? ' own' : ''}`
  const author = document.createElement('small')
  author.textContent = message.senderId === signedInUser?.uid ? 'Tú' : message.senderId
  item.append(author)
  if (message.text) {
    const text = document.createElement('p')
    text.textContent = message.text
    if (message.type === 'sticker') text.className = 'sticker-content'
    item.append(text)
  }
  if (message.fileUrl && message.fileType) {
    if (message.fileType.startsWith('image/')) {
      const image = document.createElement('img')
      image.src = message.fileUrl
      image.alt = message.fileName ?? 'Imagen compartida'
      image.loading = 'lazy'
      item.append(image)
    } else if (message.fileType.startsWith('audio/')) {
      const audio = document.createElement('audio')
      audio.src = message.fileUrl
      audio.controls = true
      item.append(audio)
    }
  }
  messages.append(item)
}

onAuthChange((user) => {
  emailInput.value = ''
  passwordInput.value = ''
  if (!user) {
    stopMessages?.()
    stopMessages = null
    stopContacts?.()
    stopContacts = null
    byId<HTMLElement>('contacts').replaceChildren()
    activeRoomId = null
    notificationsEnabled = false
    notificationsButton.textContent = 'Activar notificaciones'
    stickersPanel.hidden = true
    stickersToggle.setAttribute('aria-expanded', 'false')
    messages.replaceChildren()
    setChatEnabled(false)
    if (callSession) {
      callSession.stopListeners()
      callSession.peer.close()
      callSession.localStream.getTracks().forEach((track) => track.stop())
      callSession = null
      remoteVideo.srcObject = null
      remoteAudio.srcObject = null
      localVideo.srcObject = null
      localVideo.hidden = true
      byId<HTMLButtonElement>('hangup').hidden = true
    }
  }
  signedInUser = user
  authPanel.hidden = Boolean(user)
  workspace.hidden = !user
  identity.textContent = user ? `${user.email ?? 'Cuenta'} · UID: ${user.uid}` : 'Desconectado'
  byId<HTMLButtonElement>('signout').hidden = !user
  if (user) {
    void runAction(() => ensureUserProfile(user))
    stopContacts = listenToContacts(renderContacts, (error) => showNotice(error.message, true))
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      void enableNotifications(showPushNotification).then(() => {
        notificationsEnabled = true
        notificationsButton.textContent = 'Desactivar notificaciones'
      }).catch((error: unknown) => showNotice(readableError(error), true))
    }
  }
  if (stopIncoming) stopIncoming()
  stopIncoming = user ? listenForIncomingCalls((calls) => {
    incoming.replaceChildren()
    for (const call of calls) {
      const row = document.createElement('div')
      row.className = 'incoming-call'
      const label = document.createElement('span')
      label.textContent = `Llamada ${call.mode} de ${call.callerId}`
      const answerButton = document.createElement('button')
      answerButton.textContent = 'Contestar'
      answerButton.addEventListener('click', () => void runAction(async () => {
        callSession = await answerCall(call.id, setRemoteStream, (state) => { callState.textContent = state })
        localVideo.srcObject = callSession.localStream
        localVideo.hidden = call.mode !== 'video'
        byId<HTMLButtonElement>('hangup').hidden = false
      }))
      const rejectButton = document.createElement('button')
      rejectButton.textContent = 'Rechazar'
      rejectButton.className = 'secondary'
      rejectButton.addEventListener('click', () => void runAction(() => rejectCall(call.id)))
      row.append(label, answerButton, rejectButton)
      incoming.append(row)
    }
  }, (error) => showNotice(error.message, true)) : null
})

async function runAction(action: () => Promise<unknown>): Promise<void> {
  try {
    await action()
  } catch (error) {
    showNotice(readableError(error), true)
  }
}

function setRemoteStream(stream: MediaStream): void {
  const hasVideo = stream.getVideoTracks().length > 0
  remoteVideo.hidden = !hasVideo
  remoteAudio.hidden = hasVideo
  remoteVideo.srcObject = hasVideo ? stream : null
  remoteAudio.srcObject = hasVideo ? null : stream
}

authForm.addEventListener('submit', (event) => {
  event.preventDefault()
  void runAction(() => signInWithEmail(emailInput.value, passwordInput.value))
})
byId<HTMLButtonElement>('register').addEventListener('click', () => {
  void runAction(() => signUpWithEmail(emailInput.value, passwordInput.value))
})
byId<HTMLButtonElement>('google').addEventListener('click', () => void runAction(signInWithGoogle))
byId<HTMLButtonElement>('apple').addEventListener('click', () => void runAction(signInWithApple))
byId<HTMLFormElement>('contact-form').addEventListener('submit', (event) => {
  event.preventDefault()
  void runAction(async () => {
    const name = byId<HTMLInputElement>('contact-name').value
    const email = byId<HTMLInputElement>('contact-email').value
    await addContact(name, email)
    byId<HTMLInputElement>('contact-name').value = ''
    byId<HTMLInputElement>('contact-email').value = ''
    showNotice('Contacto guardado.')
  })
})
byId<HTMLButtonElement>('signout').addEventListener('click', () => void runAction(async () => {
  if (callSession) {
    const session = callSession
    callSession = null
    try {
      await hangUp(session)
    } finally {
      remoteVideo.srcObject = null
      remoteAudio.srcObject = null
      localVideo.srcObject = null
      localVideo.hidden = true
      byId<HTMLButtonElement>('hangup').hidden = true
    }
  }
  try {
    await disableNotifications()
  } catch (error) {
    showNotice(`No se pudieron desactivar las notificaciones: ${readableError(error)}`, true)
  }
  await signOutUser()
}))

byId<HTMLButtonElement>('open-room').addEventListener('click', () => void runAction(async () => {
  if (!signedInUser) throw new Error('Inicia sesión primero.')
  const otherUid = recipientInput.value.trim()
  activeRoomId = null
  stopMessages?.()
  stopMessages = null
  messages.replaceChildren()
  roomLabel.textContent = 'Sin conversación'
  roomState.textContent = 'Abriendo conversación…'
  setChatEnabled(false)
  let roomId: string
  try {
    roomId = await ensureDirectRoom(otherUid)
  } catch (error) {
    roomState.textContent = 'No se pudo abrir la conversación.'
    throw error
  }
  activeRoomId = roomId
  roomLabel.textContent = `Conversación: ${activeRoomId}`
  roomState.textContent = 'Conversación lista.'
  setChatEnabled(true)
  stopMessages = listenToMessages(activeRoomId, (items) => {
    messages.replaceChildren()
    for (const item of items) renderMessage(item)
    messages.scrollTop = messages.scrollHeight
  }, (error) => showNotice(error.message, true))
}))

byId<HTMLFormElement>('message-form').addEventListener('submit', (event) => {
  event.preventDefault()
  void runAction(async () => {
    if (!activeRoomId) throw new Error('Abre una conversación primero.')
    const file = attachmentInput.files?.[0] ?? null
    const text = messageInput.value.trim()
    if (!text && !file) return
    const messageId = await sendMessage(activeRoomId, text, file)
    messageInput.value = ''
    attachmentInput.value = ''
    try {
      await sendMessageNotification(activeRoomId, messageId)
    } catch (error) {
      showNotice(`Mensaje enviado; no se pudo avisar a la otra persona: ${readableError(error)}`, true)
    }
  })
})

for (const sticker of STICKERS) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'sticker-option'
  button.textContent = sticker
  button.setAttribute('aria-label', `Enviar sticker ${sticker}`)
  button.addEventListener('click', () => void runAction(async () => {
    if (!activeRoomId) throw new Error('Abre una conversación primero.')
    const messageId = await sendSticker(activeRoomId, sticker)
    stickersPanel.hidden = true
    stickersToggle.setAttribute('aria-expanded', 'false')
    try {
      await sendMessageNotification(activeRoomId, messageId)
    } catch (error) {
      showNotice(`Sticker enviado; no se pudo avisar a la otra persona: ${readableError(error)}`, true)
    }
  }))
  stickersPanel.append(button)
}
stickersToggle.addEventListener('click', () => {
  stickersPanel.hidden = !stickersPanel.hidden
  stickersToggle.setAttribute('aria-expanded', String(!stickersPanel.hidden))
})

notificationsButton.addEventListener('click', () => void runAction(async () => {
  if (notificationsEnabled) {
    await disableNotifications()
    notificationsEnabled = false
    notificationsButton.textContent = 'Activar notificaciones'
    showNotice('Notificaciones desactivadas.')
    return
  }
  await enableNotifications(showPushNotification)
  notificationsEnabled = true
  notificationsButton.textContent = 'Desactivar notificaciones'
  showNotice('Notificaciones activadas.')
}))

byId<HTMLButtonElement>('voice-call').addEventListener('click', () => void beginCall('audio'))
byId<HTMLButtonElement>('video-call').addEventListener('click', () => void beginCall('video'))
async function beginCall(mode: 'audio' | 'video'): Promise<void> {
  await runAction(async () => {
    if (!signedInUser) throw new Error('Inicia sesión primero.')
    const calleeId = recipientInput.value.trim()
    if (!calleeId) throw new Error('Escribe el UID de la otra persona.')
    callSession = await startCall(calleeId, mode, setRemoteStream, (state) => { callState.textContent = state })
    void sendCallNotification(callSession.callId).catch((error: unknown) => {
      showNotice(`Llamada iniciada; no se pudo avisar a la otra persona: ${readableError(error)}`, true)
    })
    localVideo.srcObject = callSession.localStream
    localVideo.hidden = mode !== 'video'
    byId<HTMLButtonElement>('hangup').hidden = false
  })
}

byId<HTMLButtonElement>('hangup').addEventListener('click', () => void runAction(async () => {
  const session = callSession
  callSession = null
  try {
    if (session) await hangUp(session)
  } finally {
    remoteVideo.srcObject = null
    remoteAudio.srcObject = null
    remoteVideo.hidden = true
    localVideo.srcObject = null
    localVideo.hidden = true
    byId<HTMLButtonElement>('hangup').hidden = true
  }
  callState.textContent = 'Llamada finalizada.'
}))
