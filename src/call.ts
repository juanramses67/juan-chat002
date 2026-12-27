import {
  addDoc,
  collection,
  doc,
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore'
import { auth, db } from './firebase'

export type CallMode = 'audio' | 'video'
export interface IncomingCall {
  id: string
  callerId: string
  mode: CallMode
}
export interface CallSession {
  callId: string
  peer: RTCPeerConnection
  localStream: MediaStream
  stopListeners: () => void
}
type CallStateHandler = (state: string) => void

const STUN_SERVER: RTCIceServer = { urls: 'stun:stun.l.google.com:19302' }

function requireUid(): string {
  const uid = auth.currentUser?.uid
  if (!uid) throw new Error('Debes iniciar sesión para llamar.')
  return uid
}

async function iceServers(): Promise<RTCIceServer[]> {
  const endpoint = import.meta.env.VITE_TURN_API_URL
  if (!endpoint) return [STUN_SERVER]
  const token = await auth.currentUser?.getIdToken()
  if (!token) throw new Error('No se pudo obtener la sesión para solicitar TURN.')
  const response = await fetch(endpoint, { headers: { Authorization: `Bearer ${token}` } })
  if (!response.ok) throw new Error(`El servicio TURN respondió HTTP ${response.status}.`)
  const result: unknown = await response.json()
  if (
    !result || typeof result !== 'object' || !('iceServers' in result) ||
    !Array.isArray(result.iceServers) || result.iceServers.length === 0
  ) throw new Error('La respuesta del servicio TURN no contiene servidores ICE válidos.')
  return result.iceServers as RTCIceServer[]
}

export function listenForIncomingCalls(
  callback: (calls: IncomingCall[]) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  const uid = requireUid()
  return onSnapshot(query(
    collection(db, 'calls'),
    where('calleeId', '==', uid),
    where('status', '==', 'ringing'),
  ), (snapshot) => {
    callback(snapshot.docs.flatMap((item) => {
      const data = item.data()
      return data.mode === 'audio' || data.mode === 'video'
        ? [{ id: item.id, callerId: String(data.callerId), mode: data.mode }]
        : []
    }))
  }, onError)
}

function makePeer(
  callId: string,
  role: 'caller' | 'callee',
  servers: RTCIceServer[],
  onRemoteStream: (stream: MediaStream) => void,
  onState: CallStateHandler,
): {
  peer: RTCPeerConnection
  ownCandidates: ReturnType<typeof collection>
  stopCandidates: Unsubscribe
} {
  const peer = new RTCPeerConnection({ iceServers: servers })
  const ownCandidates = collection(db, 'calls', callId, `${role}Candidates`)
  const remoteCandidates = collection(db, 'calls', callId, `${role === 'caller' ? 'callee' : 'caller'}Candidates`)
  const remoteStream = new MediaStream()
  const pendingCandidates: RTCIceCandidateInit[] = []
  let remoteDescriptionReady = false

  peer.onicecandidate = (event) => {
    if (event.candidate) {
      void addDoc(ownCandidates, event.candidate.toJSON()).catch((error: unknown) => {
        onState(`No se pudo enviar un candidato ICE: ${error instanceof Error ? error.message : 'error desconocido'}`)
      })
    }
  }
  peer.ontrack = (event) => {
    if (!remoteStream.getTracks().some((track) => track.id === event.track.id)) remoteStream.addTrack(event.track)
    onRemoteStream(remoteStream)
  }
  peer.onconnectionstatechange = () => onState(`Conexión: ${peer.connectionState}`)

  const stopCandidates = onSnapshot(remoteCandidates, (snapshot) => {
    for (const change of snapshot.docChanges()) {
      if (change.type !== 'added') continue
      const candidateDoc = change.doc
      const data = candidateDoc.data()
      const candidate = data as RTCIceCandidateInit
      if (remoteDescriptionReady) {
        void peer.addIceCandidate(candidate).catch((error: unknown) => {
          onState(`No se pudo aplicar un candidato ICE: ${error instanceof Error ? error.message : 'error desconocido'}`)
        })
      } else {
        pendingCandidates.push(candidate)
      }
    }
  }, (error) => {
    onState(`Se perdió la señalización ICE: ${error.message}`)
  })

  const applyPendingCandidates = async (): Promise<void> => {
    remoteDescriptionReady = true
    for (const candidate of pendingCandidates.splice(0)) await peer.addIceCandidate(candidate)
  }
  peer.addEventListener('signalingstatechange', () => {
    if (peer.remoteDescription) void applyPendingCandidates().catch((error: unknown) => {
      onState(`No se pudieron aplicar candidatos ICE pendientes: ${error instanceof Error ? error.message : 'error desconocido'}`)
    })
  })

  return {
    peer,
    ownCandidates,
    stopCandidates,
  }
}

function createSession(callId: string, peer: RTCPeerConnection, localStream: MediaStream, stops: Unsubscribe[]): CallSession {
  return {
    callId,
    peer,
    localStream,
    stopListeners: () => {
      for (const stop of stops) stop()
    },
  }
}

async function getLocalStream(mode: CallMode): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('La cámara y el micrófono requieren HTTPS (o localhost) y permisos del navegador.')
  }
  return navigator.mediaDevices.getUserMedia({ audio: true, video: mode === 'video' })
}

export async function startCall(
  calleeId: string,
  mode: CallMode,
  onRemoteStream: (stream: MediaStream) => void,
  onState: CallStateHandler,
): Promise<CallSession> {
  const callerId = requireUid()
  if (!calleeId || calleeId === callerId) throw new Error('El UID de destino no es válido.')
  const servers = await iceServers()
  const localStream = await getLocalStream(mode)
  const callRef = doc(collection(db, 'calls'))
  let peer: RTCPeerConnection | null = null
  let stopCandidates: Unsubscribe | null = null
  let stopCall: Unsubscribe | null = null
  let callCreated = false
  try {
    await setDoc(callRef, { callerId, calleeId, mode, status: 'ringing', createdAt: serverTimestamp() })
    callCreated = true
    const setup = makePeer(callRef.id, 'caller', servers, onRemoteStream, onState)
    peer = setup.peer
    stopCandidates = setup.stopCandidates
    localStream.getTracks().forEach((track) => setup.peer.addTrack(track, localStream))
    const offer = await setup.peer.createOffer()
    await setup.peer.setLocalDescription(offer)
    await updateDoc(callRef, { offer: { type: offer.type, sdp: offer.sdp } })
    stopCall = onSnapshot(callRef, (snapshot) => {
      const data = snapshot.data()
      if (!data) return
      if (data.answer && !setup.peer.remoteDescription) {
        void setup.peer.setRemoteDescription(data.answer as RTCSessionDescriptionInit).catch((error: unknown) => {
          onState(`No se pudo aplicar la respuesta: ${error instanceof Error ? error.message : 'error desconocido'}`)
        })
      }
      if (data.status === 'rejected') onState('La llamada fue rechazada.')
      if (data.status === 'ended') onState('La otra persona finalizó la llamada.')
    }, (error) => {
      onState(`Se perdió la señalización: ${error.message}`)
    })
    onState('Llamando…')
    return createSession(callRef.id, setup.peer, localStream, [stopCall, setup.stopCandidates])
  } catch (error) {
    stopCall?.()
    stopCandidates?.()
    peer?.close()
    localStream.getTracks().forEach((track) => track.stop())
    if (callCreated) {
      try {
        await updateDoc(callRef, { status: 'ended' })
      } catch (cleanupError) {
        onState(`No se pudo cerrar la llamada incompleta: ${cleanupError instanceof Error ? cleanupError.message : 'error desconocido'}`)
      }
    }
    throw error
  }
}

export async function answerCall(
  callId: string,
  onRemoteStream: (stream: MediaStream) => void,
  onState: CallStateHandler,
): Promise<CallSession> {
  const calleeId = requireUid()
  const callRef = doc(db, 'calls', callId)
  const snapshot = await getDoc(callRef)
  const data = snapshot.data()
  if (!snapshot.exists() || data?.calleeId !== calleeId || data.status !== 'ringing' || !data.offer) {
    throw new Error('La llamada ya no está disponible o no te pertenece.')
  }
  const mode = data.mode === 'video' ? 'video' : 'audio'
  const servers = await iceServers()
  const localStream = await getLocalStream(mode)
  let peer: RTCPeerConnection | null = null
  let stopCandidates: Unsubscribe | null = null
  let stopCall: Unsubscribe | null = null
  try {
    const setup = makePeer(callId, 'callee', servers, onRemoteStream, onState)
    peer = setup.peer
    stopCandidates = setup.stopCandidates
    localStream.getTracks().forEach((track) => setup.peer.addTrack(track, localStream))
    await setup.peer.setRemoteDescription(data.offer as RTCSessionDescriptionInit)
    const answer = await setup.peer.createAnswer()
    await setup.peer.setLocalDescription(answer)
    await updateDoc(callRef, { answer: { type: answer.type, sdp: answer.sdp }, status: 'active' })
    stopCall = onSnapshot(callRef, (updated) => {
      const status = updated.data()?.status
      if (status === 'ended') onState('La otra persona finalizó la llamada.')
      if (status === 'rejected') onState('La llamada fue rechazada.')
    }, (error) => {
      onState(`Se perdió la señalización: ${error.message}`)
    })
    onState('Llamada conectando…')
    return createSession(callId, setup.peer, localStream, [stopCall, setup.stopCandidates])
  } catch (error) {
    stopCall?.()
    stopCandidates?.()
    peer?.close()
    localStream.getTracks().forEach((track) => track.stop())
    throw error
  }
}

export async function rejectCall(callId: string): Promise<void> {
  const uid = requireUid()
  const callRef = doc(db, 'calls', callId)
  const snapshot = await getDoc(callRef)
  if (snapshot.data()?.calleeId !== uid || snapshot.data()?.status !== 'ringing') {
    throw new Error('No puedes rechazar esta llamada.')
  }
  await updateDoc(callRef, { status: 'rejected' })
}

export async function hangUp(session: CallSession): Promise<void> {
  session.stopListeners()
  session.peer.close()
  session.localStream.getTracks().forEach((track) => track.stop())
  await updateDoc(doc(db, 'calls', session.callId), { status: 'ended' })
}
