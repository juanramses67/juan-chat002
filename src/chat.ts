import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  limitToLast,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  where,
  type DocumentData,
} from 'firebase/firestore'
import { getDownloadURL, ref, uploadBytes } from 'firebase/storage'
import { auth, db, storage } from './firebase'

const MAX_FILE_BYTES = 25 * 1024 * 1024
const ALLOWED_FILE_PREFIXES = ['image/', 'audio/']

export const STICKERS = ['❤️', '😂', '🥰', '😮', '😢', '👏', '🎉', '👍', '👋', '🐱', '🐶', '🌟'] as const
export type Sticker = (typeof STICKERS)[number]

export interface ChatMessage {
  id: string
  senderId: string
  type: 'text' | 'sticker'
  text: string
  fileUrl: string | null
  fileName: string | null
  fileType: string | null
  createdAt: Date | null
}

function currentUid(): string {
  const uid = auth.currentUser?.uid
  if (!uid) throw new Error('Debes iniciar sesión para usar el chat.')
  return uid
}

export async function ensureDirectRoom(otherUid: string): Promise<string> {
  const uid = currentUid()
  const input = otherUid.trim()
  if (!input) throw new Error('Escribe el UID o correo Gmail de la otra persona.')

  let recipient = input
  if (input.includes('@')) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input)) {
      throw new Error('El correo electrónico no es válido.')
    }
    const usersQuery = query(
      collection(db, 'users'),
      where('email', '==', input.toLowerCase()),
      limit(1),
    )
    const matches = await getDocs(usersQuery)
    const match = matches.docs[0]
    if (!match) {
      throw new Error('No encontré una cuenta Firechat con ese correo. La otra persona debe iniciar sesión en la versión actual de la app primero.')
    }
    recipient = match.id
  }

  if (recipient === uid) throw new Error('No puedes abrir una conversación contigo mismo.')
  const members = [uid, recipient].sort()
  const roomKey = new TextEncoder().encode(members.join('\0'))
  const digest = await crypto.subtle.digest('SHA-256', roomKey)
  const roomId = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
  const roomRef = doc(db, 'rooms', roomId)
  const room = await getDoc(roomRef)
  if (!room.exists()) {
    await setDoc(roomRef, { memberIds: members, createdAt: serverTimestamp() })
  } else if (!Array.isArray(room.data().memberIds) || !members.every((member) => room.data().memberIds.includes(member))) {
    throw new Error('La conversación existente no coincide con estos participantes.')
  }
  return roomId
}

export function listenToMessages(
  roomId: string,
  onMessages: (messages: ChatMessage[]) => void,
  onError: (error: Error) => void,
): () => void {
  const messagesQuery = query(
    collection(db, 'rooms', roomId, 'messages'),
    orderBy('createdAt', 'asc'),
    limitToLast(100),
  )
  return onSnapshot(messagesQuery, (snapshot) => {
    onMessages(snapshot.docs.map((item) => {
      const data = item.data() as DocumentData
      return {
        id: item.id,
        senderId: String(data.senderId),
        type: data.type === 'sticker' ? 'sticker' : 'text',
        text: typeof data.text === 'string' ? data.text : '',
        fileUrl: typeof data.fileUrl === 'string' ? data.fileUrl : null,
        fileName: typeof data.fileName === 'string' ? data.fileName : null,
        fileType: typeof data.fileType === 'string' ? data.fileType : null,
        createdAt: data.createdAt?.toDate?.() ?? null,
      }
    }))
  }, onError)
}

export async function sendMessage(roomId: string, text: string, file: File | null): Promise<string> {
  const uid = currentUid()
  const cleanText = text.trim()
  if (!cleanText && !file) throw new Error('Escribe un mensaje o selecciona un archivo.')

  let fileUrl: string | null = null
  let fileName: string | null = null
  let fileType: string | null = null
  if (file) {
    if (file.size > MAX_FILE_BYTES) throw new Error('El archivo supera el límite de 25 MiB.')
    if (!ALLOWED_FILE_PREFIXES.some((prefix) => file.type.startsWith(prefix))) {
      throw new Error('Solo se permiten imágenes y archivos de audio.')
    }
    const safeName = file.name.replace(/[^\w.-]/g, '_').slice(-100) || 'archivo'
    const objectRef = ref(storage, `rooms/${roomId}/${uid}/${crypto.randomUUID()}-${safeName}`)
    await uploadBytes(objectRef, file, { contentType: file.type })
    fileUrl = await getDownloadURL(objectRef)
    fileName = file.name
    fileType = file.type
  }

  const message = await addDoc(collection(db, 'rooms', roomId, 'messages'), {
    senderId: uid,
    type: 'text',
    text: cleanText,
    fileUrl,
    fileName,
    fileType,
    createdAt: serverTimestamp(),
  })
  return message.id
}

export async function sendSticker(roomId: string, sticker: Sticker): Promise<string> {
  const uid = currentUid()
  if (!STICKERS.includes(sticker)) throw new Error('El sticker seleccionado no es válido.')

  const message = await addDoc(collection(db, 'rooms', roomId, 'messages'), {
    senderId: uid,
    type: 'sticker',
    text: sticker,
    fileUrl: null,
    fileName: null,
    fileType: null,
    createdAt: serverTimestamp(),
  })
  return message.id
}
