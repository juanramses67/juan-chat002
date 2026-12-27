import {
  collection,
  doc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  deleteDoc,
  where,
  type DocumentData,
} from 'firebase/firestore'
import type { User } from 'firebase/auth'
import { auth, db } from './firebase'

export interface Contact {
  id: string
  name: string
  email: string
  uid: string | null
  createdAt: Date | null
}

function currentUid(): string {
  const uid = auth.currentUser?.uid
  if (!uid) throw new Error('Debes iniciar sesión para guardar contactos.')
  return uid
}

function normalizedEmail(email: string): string {
  const value = email.trim().toLowerCase()
  if (!value || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    throw new Error('Introduce un correo electrónico válido.')
  }
  return value
}

async function emailId(email: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function ensureUserProfile(user: User): Promise<void> {
  if (!user.email) return
  await setDoc(doc(db, 'users', user.uid), {
    uid: user.uid,
    email: normalizedEmail(user.email),
    displayName: user.displayName ?? '',
    updatedAt: serverTimestamp(),
  }, { merge: true })
}

export async function addContact(name: string, email: string): Promise<void> {
  const ownerUid = currentUid()
  const cleanEmail = normalizedEmail(email)
  const usersQuery = query(
    collection(db, 'users'),
    where('email', '==', cleanEmail),
    limit(1),
  )
  const matches = await getDocs(usersQuery)
  const match = matches.docs[0]
  const resolvedUid = match?.id ?? null

  if (resolvedUid === ownerUid) throw new Error('No puedes agregarte a ti mismo como contacto.')

  const id = await emailId(cleanEmail)
  await setDoc(doc(db, 'users', ownerUid, 'contacts', id), {
    name: name.trim().slice(0, 80),
    email: cleanEmail,
    uid: resolvedUid,
    createdAt: serverTimestamp(),
  })
}

export function listenToContacts(
  onContacts: (contacts: Contact[]) => void,
  onError: (error: Error) => void,
): () => void {
  const uid = currentUid()
  const contactsQuery = query(
    collection(db, 'users', uid, 'contacts'),
    orderBy('createdAt', 'desc'),
  )
  return onSnapshot(contactsQuery, (snapshot) => {
    onContacts(snapshot.docs.map((item) => {
      const data = item.data() as DocumentData
      return {
        id: item.id,
        name: typeof data.name === 'string' ? data.name : '',
        email: typeof data.email === 'string' ? data.email : '',
        uid: typeof data.uid === 'string' ? data.uid : null,
        createdAt: data.createdAt?.toDate?.() ?? null,
      }
    }))
  }, onError)
}

export async function removeContact(contactId: string): Promise<void> {
  await deleteDoc(doc(db, 'users', currentUid(), 'contacts', contactId))
}
