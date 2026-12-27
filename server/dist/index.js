import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
const required = ['FIREBASE_SERVICE_ACCOUNT_JSON', 'FRONTEND_ORIGIN'];
for (const key of required) {
    if (!process.env[key])
        throw new Error(`Falta la variable de entorno ${key}.`);
}
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
if (getApps().length === 0) {
    initializeApp({ credential: cert(serviceAccount) });
}
const app = express();
const allowedOrigin = process.env.FRONTEND_ORIGIN;
const firestore = getFirestore();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((request, response, next) => {
    const origin = request.get('origin');
    if (origin && origin === allowedOrigin) {
        response.setHeader('Access-Control-Allow-Origin', allowedOrigin);
        response.setHeader('Vary', 'Origin');
        response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (request.method === 'OPTIONS') {
        response.sendStatus(origin === allowedOrigin ? 204 : 403);
        return;
    }
    next();
});
app.use(express.json({ limit: '4kb' }));
app.get('/health', (_request, response) => response.json({ status: 'ok' }));
async function verifiedUid(request, response) {
    const authorization = request.get('authorization');
    if (!authorization?.startsWith('Bearer ')) {
        response.status(401).json({ error: 'Se requiere un token de Firebase.' });
        return null;
    }
    try {
        return (await getAuth().verifyIdToken(authorization.slice('Bearer '.length))).uid;
    }
    catch {
        response.status(401).json({ error: 'El token de Firebase no es válido o expiró.' });
        return null;
    }
}
function isRequestBody(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
async function sendPush(userId, title, body, type) {
    const snapshot = await firestore.collection('users').doc(userId).collection('notificationTokens').get();
    const registrations = snapshot.docs.flatMap((item) => {
        const token = item.data().token;
        return typeof token === 'string' && token ? [{ ref: item.ref, token }] : [];
    });
    let sent = 0;
    for (let index = 0; index < registrations.length; index += 500) {
        const batch = registrations.slice(index, index + 500);
        const result = await getMessaging().sendEachForMulticast({
            tokens: batch.map((item) => item.token),
            data: { title, body, type, link: allowedOrigin },
            webpush: { headers: { Urgency: type === 'call' ? 'high' : 'normal' } },
        });
        sent += result.successCount;
        await Promise.all(result.responses.flatMap((item, position) => !item.success && (item.error?.code === 'messaging/registration-token-not-registered' ||
            item.error?.code === 'messaging/invalid-registration-token')
            ? [batch[position].ref.delete()]
            : []));
    }
    return sent;
}
const notificationLimit = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: 'draft-8', legacyHeaders: false });
app.post('/api/notify/message', notificationLimit, async (request, response) => {
    const uid = await verifiedUid(request, response);
    if (!uid)
        return;
    const body = request.body;
    if (!isRequestBody(body) ||
        typeof body.roomId !== 'string' || !/^[a-f0-9]{64}$/.test(body.roomId) ||
        typeof body.messageId !== 'string' || !/^[A-Za-z0-9_-]{1,150}$/.test(body.messageId)) {
        response.status(400).json({ error: 'Se requieren un roomId y un messageId válidos.' });
        return;
    }
    try {
        const room = await firestore.collection('rooms').doc(body.roomId).get();
        const message = await firestore.collection('rooms').doc(body.roomId).collection('messages').doc(body.messageId).get();
        const memberIds = room.data()?.memberIds;
        const messageData = message.data();
        if (!room.exists || !message.exists || !Array.isArray(memberIds) ||
            !memberIds.includes(uid) || messageData?.senderId !== uid) {
            response.status(403).json({ error: 'No puedes notificar sobre este mensaje.' });
            return;
        }
        const recipientId = memberIds.find((member) => typeof member === 'string' && member !== uid);
        if (!recipientId) {
            response.status(400).json({ error: 'La conversación no tiene un destinatario válido.' });
            return;
        }
        const messageBody = messageData.type === 'sticker'
            ? 'Te enviaron un sticker.'
            : messageData.fileType === 'image/gif'
                ? 'Te enviaron un GIF.'
                : messageData.fileType?.startsWith('audio/')
                    ? 'Te enviaron un audio.'
                    : messageData.fileType?.startsWith('image/')
                        ? 'Te enviaron una imagen.'
                        : 'Tienes un mensaje nuevo.';
        const sent = await sendPush(recipientId, 'Nuevo mensaje en Firechat', messageBody, 'message');
        response.json({ sent });
    }
    catch (error) {
        console.error('Message notification failed.', error instanceof Error ? error.message : 'Unknown error');
        response.status(502).json({ error: 'No se pudo enviar la notificación del mensaje.' });
    }
});
app.post('/api/notify/call', notificationLimit, async (request, response) => {
    const uid = await verifiedUid(request, response);
    if (!uid)
        return;
    const body = request.body;
    if (!isRequestBody(body) || typeof body.callId !== 'string' || !/^[A-Za-z0-9_-]{1,150}$/.test(body.callId)) {
        response.status(400).json({ error: 'Se requiere un callId válido.' });
        return;
    }
    try {
        const call = await firestore.collection('calls').doc(body.callId).get();
        const data = call.data();
        if (!call.exists || data?.callerId !== uid || data.status !== 'ringing' || typeof data.calleeId !== 'string') {
            response.status(403).json({ error: 'No puedes notificar sobre esta llamada.' });
            return;
        }
        if (data.mode !== 'audio' && data.mode !== 'video') {
            response.status(400).json({ error: 'El modo de llamada no es válido.' });
            return;
        }
        const sent = await sendPush(data.calleeId, 'Llamada entrante en Firechat', `Tienes una llamada de ${data.mode} entrante.`, 'call');
        response.json({ sent });
    }
    catch (error) {
        console.error('Call notification failed.', error instanceof Error ? error.message : 'Unknown error');
        response.status(502).json({ error: 'No se pudo enviar la notificación de llamada.' });
    }
});
app.get('/api/turn', rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false }), async (request, response) => {
    if (!(await verifiedUid(request, response)))
        return;
    const accountSid = process.env.TWILIO_ACCOUNT_SID;
    const apiKey = process.env.TWILIO_API_KEY;
    const apiSecret = process.env.TWILIO_API_SECRET;
    if (!accountSid || !apiKey || !apiSecret) {
        response.status(503).json({ error: 'El servicio TURN no está configurado.' });
        return;
    }
    const basic = Buffer.from(`${apiKey}:${apiSecret}`).toString('base64');
    let twilioResponse;
    try {
        twilioResponse = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Tokens.json`, {
            method: 'POST',
            headers: {
                Authorization: `Basic ${basic}`,
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({ Ttl: '3600' }),
            signal: AbortSignal.timeout(10_000),
        });
    }
    catch (error) {
        console.error('Twilio token request failed.', error instanceof Error ? error.message : 'Unknown network error');
        response.status(502).json({ error: 'No se pudo contactar al proveedor TURN.' });
        return;
    }
    if (!twilioResponse.ok) {
        console.error(`Twilio token request failed with HTTP ${twilioResponse.status}.`);
        response.status(502).json({ error: 'No se pudieron generar credenciales TURN.' });
        return;
    }
    let token;
    try {
        token = await twilioResponse.json();
    }
    catch {
        response.status(502).json({ error: 'Twilio devolvió una respuesta no válida.' });
        return;
    }
    const validIceServers = token.ice_servers?.filter((server) => typeof server.urls === 'string' ||
        (Array.isArray(server.urls) && server.urls.length > 0 && server.urls.every((url) => typeof url === 'string')));
    if (!validIceServers?.length) {
        response.status(502).json({ error: 'Twilio devolvió una respuesta TURN inválida.' });
        return;
    }
    response.setHeader('Cache-Control', 'no-store');
    response.json({
        iceServers: validIceServers.map((server) => ({
            urls: server.urls,
            ...(server.username ? { username: server.username } : {}),
            ...(server.credential ? { credential: server.credential } : {}),
        })),
        ttl: Number(token.ttl) || 3600,
    });
});
const port = Number(process.env.PORT) || 3000;
app.listen(port, '0.0.0.0', () => console.log(`Firechat API escuchando en ${port}.`));
