const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const pino = require('pino');
const os = require('os');

// Upload each media file to WhatsApp once and reuse it for every contact: Render bills outbound bandwidth.
// Baileys caches uploads only for {url} media, so the buffer goes to a temp file named by its hash.
const MEDIA_DIR = path.join(os.tmpdir(), 'kirimrasa-media');
const MEDIA_TTL_MS = 60 * 60 * 1000; // how long a WhatsApp upload is reused
const MEDIA_FILE_TTL_MS = 24 * 60 * 60 * 1000; // how long an unused file stays on disk
const MEDIA_ID = /^[a-f0-9]{64}$/;

function pruneMediaDir() {
    for (const name of fs.readdirSync(MEDIA_DIR)) {
        const old = path.join(MEDIA_DIR, name);
        try { if (Date.now() - fs.statSync(old).mtimeMs > MEDIA_FILE_TTL_MS) fs.unlinkSync(old); } catch (_) {}
    }
}

/** A file stored by POST /api/media, or null when it is unknown or already pruned. */
function uploadedMedia(id) {
    if (!MEDIA_ID.test(id)) return null;
    const file = path.join(MEDIA_DIR, id);
    try {
        const meta = JSON.parse(fs.readFileSync(file + '.json', 'utf8'));
        if (!fs.existsSync(file)) return null;
        const now = new Date();
        fs.utimesSync(file, now, now);
        fs.utimesSync(file + '.json', now, now);
        return { file, mime: meta.mime || 'application/octet-stream', name: meta.name || 'file' };
    } catch (_) {
        return null;
    }
}

function createMediaCache() {
    const store = new Map();
    return {
        get: (key) => {
            const e = store.get(key);
            if (!e) return undefined;
            if (Date.now() - e.at > MEDIA_TTL_MS) { store.delete(key); return undefined; }
            return e.value;
        },
        set: (key, value) => {
            store.set(key, { value, at: Date.now() });
            if (store.size > 200) store.delete(store.keys().next().value);
            return true;
        },
        del: (key) => store.delete(key),
        flushAll: () => store.clear()
    };
}

function mediaSource(buffer) {
    try {
        fs.mkdirSync(MEDIA_DIR, { recursive: true });
        const file = path.join(MEDIA_DIR, crypto.createHash('sha256').update(buffer).digest('hex'));
        if (fs.existsSync(file)) {
            const now = new Date();
            fs.utimesSync(file, now, now);
        } else {
            pruneMediaDir();
            fs.writeFileSync(file, buffer);
        }
        return { url: file };
    } catch (_) {
        return buffer; // disk trouble: upload directly as before
    }
}
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    delay,
    BufferJSON
} = require('baileys');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || '';
const SESSIONS_DIR = process.env.SESSIONS_DIR || path.join(__dirname, 'sessions');

// Without a key, anyone can read session credentials via /api/nodes/:id/session
if (!API_KEY && process.env.NODE_ENV === 'production') {
    console.error('API_KEY env var is required in production. Refusing to start.');
    process.exit(1);
}

if (!fs.existsSync(SESSIONS_DIR)) {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

// Logger
const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

app.use(cors());

// Web version (on when APP_PASSWORD or API_KEY is set; a gateway with only API_KEY then serves Sapa
// with that key as its password, so any Kirimrasa gateway works with Sapa banyak). Mounted before the 50 MB body parsers so its
// routes use their own smaller limits; it also serves web/index.html at "/".
// Returns the reply/receipt tracking hooks the socket events below feed.
const web = process.env.APP_PASSWORD || process.env.API_KEY ? require('./webapp').mount(app, {
    ensureConnected, sendMessage, requestPairing, disconnectNode, nodeStatus, markUnavailable, SESSIONS_DIR, logger
}) : null;

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Health & Uptime Ping Endpoints
app.get('/', (req, res) => {
    res.json({
        service: 'Kirimrasa WhatsApp Gateway',
        status: 'UP',
        uptime: process.uptime(),
        activeNodes: nodeMap.size
    });
});

app.get('/health', (req, res) => {
    res.json({ status: 'OK', uptime: process.uptime() });
});

// In-memory active nodes map
// nodeMap: nodeId -> { sock, state, saveCreds, status, phoneNumber, wsClients: Set }
const nodeMap = new Map();

// Message Store to resolve E2EE Signal protocol retry requests ("Waiting for this message")
const messageStore = new Map();

function saveMessageToStore(messageId, messageContent) {
    if (!messageId || !messageContent) return;
    if (messageStore.size > 2000) {
        const iter = messageStore.keys();
        for (let i = 0; i < 500; i++) {
            messageStore.delete(iter.next().value);
        }
    }
    messageStore.set(messageId, messageContent);
}

// Messages this gateway sent are also kept on disk per node. When one of the sender's own
// devices (the main phone) can't decrypt its copy, it asks the gateway to resend it; without
// the original the phone shows "Waiting for this message" forever. The RAM store alone is lost
// on restarts and the request often arrives after the idle close, so keep 7 days on disk.
const SENT_STORE_MAX = 500;
const SENT_STORE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const sentStores = new Map(); // nodeId -> { [messageId]: { m: message, t: sentAt } }

function sentStorePath(nodeId) {
    return path.join(SESSIONS_DIR, `node_${nodeId}`, 'sent-messages.json');
}

function sentStore(nodeId) {
    let store = sentStores.get(nodeId);
    if (!store) {
        try {
            store = JSON.parse(fs.readFileSync(sentStorePath(nodeId), 'utf-8'), BufferJSON.reviver);
        } catch (_) {
            store = {};
        }
        sentStores.set(nodeId, store);
    }
    return store;
}

function rememberSent(nodeId, messageId, message) {
    saveMessageToStore(messageId, message);
    if (!nodeId) return;
    const store = sentStore(nodeId);
    store[messageId] = { m: message, t: Date.now() };
    const cutoff = Date.now() - SENT_STORE_TTL_MS;
    let ids = Object.keys(store).filter((id) => {
        if (store[id].t >= cutoff) return true;
        delete store[id];
        return false;
    });
    if (ids.length > SENT_STORE_MAX) {
        ids.sort((a, b) => store[a].t - store[b].t)
            .slice(0, ids.length - SENT_STORE_MAX)
            .forEach((id) => delete store[id]);
    }
    try {
        const file = sentStorePath(nodeId);
        fs.writeFileSync(file + '.tmp', JSON.stringify(store, BufferJSON.replacer));
        fs.renameSync(file + '.tmp', file);
    } catch (err) {
        logger.warn({ nodeId, err: err.message }, 'Could not save sent-message store');
    }
}

function lookupSent(nodeId, messageId) {
    return messageStore.get(messageId) || sentStore(nodeId)[messageId]?.m || undefined;
}

// Helper: Normalize Indonesian & international phone numbers
function normalizePhone(phone) {
    let clean = phone.replace(/[^0-9]/g, '');
    if (clean.startsWith('0')) {
        clean = '62' + clean.slice(1);
    } else if (clean.startsWith('8')) {
        clean = '62' + clean;
    }
    return clean;
}

// Authentication middleware. The Android app may also use the web password (APP_PASSWORD) as
// its key, so a friend only has to copy the server address and the password they chose.
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const keyFailures = new Map(); // ip -> { count, since }

function sameSecret(given, expected) {
    if (!expected) return false;
    const a = crypto.createHash('sha256').update(given).digest();
    const b = crypto.createHash('sha256').update(expected).digest();
    return crypto.timingSafeEqual(a, b);
}

function isAuthorized(headers, ip = '') {
    if (!API_KEY) return true;
    const f = keyFailures.get(ip);
    if (f && f.count >= 10 && Date.now() - f.since < 60000) return false;
    const given = (headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
    const ok = !!given && (sameSecret(given, API_KEY.trim()) || sameSecret(given, APP_PASSWORD.trim()));
    if (ok) {
        keyFailures.delete(ip);
    } else if (given) {
        // Slow down guessing of the (user-chosen) password: 10 wrong keys per IP per minute
        const fresh = !f || Date.now() - f.since >= 60000;
        keyFailures.set(ip, fresh ? { count: 1, since: Date.now() } : { count: f.count + 1, since: f.since });
    }
    return ok;
}

function authMiddleware(req, res, next) {
    if (isAuthorized(req.headers, req.ip)) return next();
    return res.status(401).json({ error: 'Unauthorized: Invalid API Key' });
}

// Helper: Broadcast status to connected WebSockets for this node
function broadcastStatus(nodeId, status) {
    const node = nodeMap.get(nodeId);
    if (!node || !node.wsClients) return;
    const payload = JSON.stringify({ nodeId, status, timestamp: Date.now() });
    for (const ws of node.wsClients) {
        if (ws.readyState === ws.OPEN) {
            ws.send(payload);
        }
    }
}

// Baileys silently drops available/unavailable presence when creds.me.name is empty, which is
// common right after a pairing-code login. The companion then stays "online" and the main phone
// mutes its notifications, so fill the name from what WhatsApp already gave us.
async function markUnavailable(sock) {
    const me = sock?.authState?.creds?.me;
    if (!me) return;
    if (!me.name) {
        me.name = me.notify || me.verifiedName || (me.id || '').split(/[:@]/)[0] || 'Kirimrasa';
    }
    await sock.sendPresenceUpdate('unavailable');
}

// A linked device with an open socket shows as "Active" and the main phone mutes its
// notifications, even with presence unavailable. So the socket only stays open while there is
// work: it closes after IDLE_MS without sends and reopens on the next send ("STANDBY").
const IDLE_MS = parseInt(process.env.IDLE_MS || '120000', 10);
const WAKE_TIMEOUT_MS = 25000;
// After a send, the main phone may ask for a resend while the socket is already idle-closed.
// One short reconnect later lets those requests reach the gateway and get answered.
const CATCHUP_MS = parseInt(process.env.CATCHUP_MS || '600000', 10);

// Noise keys of creds WhatsApp logged out (kept until restart)
const loggedOutCreds = new Set();

// Closes that reconnecting cannot fix: 403 = WhatsApp refused the account (usually banned),
// 440 = the same account was opened elsewhere and two gateways would keep kicking each other
const REFUSED_CLOSES = { 403: 'FORBIDDEN', 440: 'REPLACED' };
const REFUSED_TEXT = {
    FORBIDDEN: 'WhatsApp menolak akun ini (kemungkinan diblokir). Gateway berhenti mencoba menyambung.',
    REPLACED: 'Akun ini sedang dipakai di server lain. Hentikan server lain itu, lalu coba lagi.'
};
const REPLACED_RETRY_MS = 10 * 60 * 1000;

/** The refusal that keeps this node offline, or null once it may connect again. */
function nodeProblem(node) {
    if (!node?.problem) return null;
    if (node.problem === 'REPLACED' && Date.now() - node.problemAt > REPLACED_RETRY_MS) return null;
    return node.problem;
}

/** End of WhatsApp's "can't start new chats" restriction (ms), or null when there is none. */
function restrictedUntil(node) {
    return node?.restrictedUntil > Date.now() ? node.restrictedUntil : null;
}

/** False only when WhatsApp says the number has no account; unknown answers let the send go ahead. */
async function isOnWhatsApp(node, cleanPhone) {
    node.waCache = node.waCache || new Map();
    if (node.waCache.has(cleanPhone)) return node.waCache.get(cleanPhone);
    try {
        const found = await node.sock.onWhatsApp(cleanPhone);
        if (!Array.isArray(found)) return true;
        const exists = found.some(r => r.exists);
        node.waCache.set(cleanPhone, exists);
        return exists;
    } catch (_) {
        return true;
    }
}

function credsKey(creds) {
    const pub = creds?.noiseKey?.public;
    return pub ? Buffer.from(pub).toString('base64') : null;
}

function hasRegisteredCreds(nodeId) {
    try {
        const creds = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, `node_${nodeId}`, 'creds.json'), 'utf-8'));
        return creds?.registered === true;
    } catch (_) {
        return false;
    }
}

function touchActivity(nodeId) {
    const node = nodeMap.get(nodeId);
    if (!node) return;
    clearTimeout(node.idleTimer);
    node.idleTimer = setTimeout(() => {
        if (node.sock && node.status === 'CONNECTED') {
            logger.info({ nodeId }, 'Idle: closing socket so the phone keeps its notifications');
            node.idleClosing = true;
            try { node.sock.end(undefined); } catch (_) {}
            if (node.pendingCatchup) {
                node.pendingCatchup = false;
                clearTimeout(node.catchupTimer);
                node.catchupTimer = setTimeout(() => {
                    logger.info({ nodeId }, 'Catch-up reconnect for resend requests');
                    ensureConnected(nodeId).catch(() => {});
                }, CATCHUP_MS);
            }
        }
    }, IDLE_MS);
}

/** Opens the socket from saved creds if needed and waits until WhatsApp accepts it. */
async function ensureConnected(nodeId) {
    let node = nodeMap.get(nodeId);
    if (nodeProblem(node)) return null;
    if (node?.sock && node.status === 'CONNECTED') {
        touchActivity(nodeId);
        return node;
    }
    if (!(node?.sock) && !hasRegisteredCreds(nodeId)) return null;
    node = await getOrCreateSocket(nodeId);
    const start = Date.now();
    while (node.status !== 'CONNECTED' && Date.now() - start < WAKE_TIMEOUT_MS) {
        await delay(300);
        node = nodeMap.get(nodeId) || node;
    }
    if (node.status !== 'CONNECTED') return null;
    touchActivity(nodeId);
    return node;
}

// Initialize Baileys Socket for a node
async function getOrCreateSocket(nodeId, phoneNumber = null) {
    let node = nodeMap.get(nodeId);
    // Reuse a live or connecting socket; a second socket on the same creds makes WA kick both (440 loop)
    if (node && node.sock && node.status !== 'DISCONNECTED') {
        return node;
    }

    const sessionPath = path.join(SESSIONS_DIR, `node_${nodeId}`);
    if (!fs.existsSync(sessionPath)) {
        fs.mkdirSync(sessionPath, { recursive: true });
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        logger,
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        browser: ['Ubuntu', 'Chrome', '20.0.04'],
        generateHighQualityLinkPreview: true,
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 25000,
        emitOwnEvents: false,
        retryRequestDelayMs: 250,
        markOnlineOnConnect: false,
        syncFullHistory: false,
        mediaCache: createMediaCache(),
        getMessage: async (key) => {
            if (key?.id) {
                return lookupSent(nodeId, key.id);
            }
            return undefined;
        }
    });

    if (!node) {
        node = {
            id: nodeId,
            sock,
            state,
            saveCreds,
            status: state.creds?.registered ? 'CONNECTING' : 'DISCONNECTED',
            phoneNumber: phoneNumber || '',
            wsClients: new Set()
        };
        nodeMap.set(nodeId, node);
    } else {
        node.id = nodeId;
        node.sock = sock;
        node.state = state;
        node.saveCreds = saveCreds;
        node.status = state.creds?.registered ? 'CONNECTING' : 'DISCONNECTED';
        if (phoneNumber) node.phoneNumber = phoneNumber;
    }

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async ({ messages }) => {
        for (const msg of messages) {
            if (msg.key?.id && msg.message) {
                saveMessageToStore(msg.key.id, msg.message);
            }
        }
        if (web) {
            const lidToPn = lid => sock.signalRepository?.lidMapping?.getPNForLID?.(lid);
            web.onMessages(messages, lidToPn).catch(err => logger.warn({ nodeId, err: err.message }, 'Reply tracking failed'));
        }
    });
    sock.ev.on('messages.update', updates => web?.onUpdates(updates));
    sock.ev.on('message-receipt.update', receipts => web?.onReceipts(receipts));

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        // Ignore events from a socket that has already been replaced
        if (node.sock !== sock) return;
        if (update.reachoutTimeLock) {
            const lock = update.reachoutTimeLock;
            node.restrictedUntil = lock.isActive ? (lock.timeEnforcementEnds?.getTime?.() || Date.now() + 60000) : null;
            logger.warn({ nodeId, lock }, 'Reachout timelock update');
        }
        if (connection === 'close' && node.idleClosing) {
            node.idleClosing = false;
            node.sock = null;
            node.status = 'STANDBY';
            broadcastStatus(nodeId, 'STANDBY');
            return;
        }
        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            node.status = 'DISCONNECTED';
            broadcastStatus(nodeId, 'DISCONNECTED');
            logger.warn({ nodeId, statusCode }, 'Connection closed');

            const refusal = REFUSED_CLOSES[statusCode];
            if (refusal) {
                node.problem = refusal;
                node.problemAt = Date.now();
                logger.warn({ nodeId, statusCode, refusal }, 'WhatsApp refused the connection; not reconnecting');
            } else if (shouldReconnect) {
                // 1 s doubling up to 60 s, plus jitter, so an outage is not hammered every 5 s
                node.retries = (node.retries || 0) + 1;
                const wait = Math.min(60000, 1000 * 2 ** (node.retries - 1)) + Math.floor(Math.random() * 1000);
                logger.info({ nodeId, attempt: node.retries, wait }, 'Attempting reconnection');
                setTimeout(() => {
                    if (nodeMap.get(nodeId) === node && node.sock === sock) {
                        getOrCreateSocket(nodeId, node.phoneNumber).catch(() => {});
                    }
                }, wait);
            } else {
                logger.warn({ nodeId }, 'Logged out from device, deleting session credentials');
                const deadKey = credsKey(node.state?.creds);
                if (deadKey) loggedOutCreds.add(deadKey);
                try {
                    fs.rmSync(sessionPath, { recursive: true, force: true });
                } catch (_) {}
            }
        } else if (connection === 'open') {
            node.status = 'CONNECTED';
            node.retries = 0;
            node.problem = null;
            // WhatsApp only pushes a restriction when it changes, so ask once per connection
            sock.fetchAccountReachoutTimelock?.().catch(() => {});
            broadcastStatus(nodeId, 'CONNECTED');
            touchActivity(nodeId);
            logger.info({ nodeId }, 'WhatsApp connection established successfully!');
            // Keep companion presence as unavailable so main phone retains vibrations & notifications
            try {
                await markUnavailable(sock);
            } catch (err) {
                logger.warn({ nodeId, err: err.message }, 'Failed to set presence to unavailable on connect');
            }
        } else if (connection === 'connecting') {
            node.status = 'CONNECTING';
            broadcastStatus(nodeId, 'CONNECTING');
        }
    });

    return node;
}

/** Returns { code } with a fresh 8-char pairing code, or { alreadyConnected: true }. Throws on failure. */
async function requestPairing(nodeId, cleanPhone) {
    const sessionPath = path.join(SESSIONS_DIR, `node_${nodeId}`);
    // Not logged in yet: drop the old socket and credentials so pairing starts clean
    const existing = nodeMap.get(nodeId);
    if (!existing?.sock && hasRegisteredCreds(nodeId)) {
        return { alreadyConnected: true };
    }
    if (!existing?.sock?.authState?.creds?.registered) {
        if (existing?.sock) {
            const oldSock = existing.sock;
            existing.sock = null;
            existing.status = 'DISCONNECTED';
            try { oldSock.end(undefined); } catch (_) {}
        }
        if (fs.existsSync(sessionPath)) {
            fs.rmSync(sessionPath, { recursive: true, force: true });
        }
    }

    const node = await getOrCreateSocket(nodeId, cleanPhone);
    node.phoneNumber = cleanPhone;

    // Give socket a brief moment to connect to WA WebSocket
    await delay(2000);

    if (node.sock.authState.creds.registered) return { alreadyConnected: true };
    const code = await node.sock.requestPairingCode(cleanPhone);
    logger.info({ nodeId, cleanPhone, code }, 'Pairing code generated');
    return { code };
}

// REST ROUTES

// 2. Request Pairing Code (8 digits)
app.post('/api/nodes/:nodeId/pair', authMiddleware, async (req, res) => {
    const { nodeId } = req.params;
    const { phoneNumber } = req.body;

    if (!phoneNumber) {
        return res.status(400).json({ error: 'Parameter phoneNumber wajib diisi' });
    }

    const cleanPhone = normalizePhone(phoneNumber);

    try {
        const { code, alreadyConnected } = await requestPairing(nodeId, cleanPhone);
        if (!alreadyConnected) {
            return res.json({
                success: true,
                code: code,
                pairingCode: code,
                phoneNumber: cleanPhone,
                expiresInSeconds: 180
            });
        } else {
            return res.json({
                success: true,
                status: 'ALREADY_CONNECTED',
                message: 'Perangkat sudah terhubung'
            });
        }
    } catch (err) {
        logger.error({ err: err.message }, 'Gagal mendapatkan pairing code');
        return res.status(500).json({
            error: 'Gagal membuat pairing code: ' + (err.message || err)
        });
    }
});

// 3. Node Connection Status
function nodeStatus(nodeId) {
    let node = nodeMap.get(nodeId);

    // Status checks never open the socket (that would keep the device "Active"); a logged-in
    // account without a live socket is STANDBY and wakes on the next send
    const sleeping = !node?.sock && hasRegisteredCreds(nodeId);
    const status = sleeping ? 'STANDBY' : (node ? node.status : 'DISCONNECTED');
    return {
        nodeId,
        status,
        phoneNumber: node?.phoneNumber || '',
        registered: (sleeping || node?.sock?.user || node?.sock?.authState?.creds?.registered) ? true : false,
        problem: nodeProblem(node),
        restrictedUntil: restrictedUntil(node)
    };
}

app.get('/api/nodes/:nodeId/status', authMiddleware, async (req, res) => {
    return res.json(nodeStatus(req.params.nodeId));
});

// Export Session for client-side persistence (survives Render ephemeral restarts)
app.get('/api/nodes/:nodeId/session', authMiddleware, async (req, res) => {
    const { nodeId } = req.params;
    const sessionPath = path.join(SESSIONS_DIR, `node_${nodeId}`);
    const credsPath = path.join(sessionPath, 'creds.json');
    if (!fs.existsSync(sessionPath) || !fs.existsSync(credsPath)) {
        return res.status(404).json({ error: 'No active session credentials found' });
    }
    try {
        const fileNames = fs.readdirSync(sessionPath);
        const files = {};
        for (const fname of fileNames) {
            if (fname.endsWith('.json')) {
                files[fname] = fs.readFileSync(path.join(sessionPath, fname), 'utf-8');
            }
        }
        const node = nodeMap.get(nodeId);
        return res.json({
            success: true,
            nodeId,
            phoneNumber: node?.phoneNumber || '',
            registered: node?.sock?.authState?.creds?.registered || true,
            files
        });
    } catch (err) {
        return res.status(500).json({ error: 'Failed to export session: ' + err.message });
    }
});

// Import Session to restore credentials after server restart
app.post('/api/nodes/:nodeId/session', authMiddleware, async (req, res) => {
    const { nodeId } = req.params;
    const { files, phoneNumber } = req.body;
    if (!files || typeof files !== 'object' || Object.keys(files).length === 0) {
        return res.status(400).json({ error: 'files map is required and cannot be empty' });
    }
    // The app keeps a backup of the creds; once WhatsApp logged them out, restoring them only
    // kills a pairing in progress and gets logged out again
    try {
        const creds = JSON.parse(files['creds.json'] || 'null', BufferJSON.reviver);
        if (loggedOutCreds.has(credsKey(creds))) {
            return res.status(410).json({ error: 'LOGGED_OUT', message: 'Session was logged out on the phone; link again' });
        }
    } catch (_) {}
    const sessionPath = path.join(SESSIONS_DIR, `node_${nodeId}`);
    if (!fs.existsSync(sessionPath)) {
        fs.mkdirSync(sessionPath, { recursive: true });
    }
    try {
        const existingNode = nodeMap.get(nodeId);
        if (existingNode && existingNode.sock) {
            try { existingNode.sock.end(undefined); } catch (_) {}
            nodeMap.delete(nodeId);
        }

        for (const [fname, content] of Object.entries(files)) {
            const safeName = path.basename(fname);
            if (safeName.endsWith('.json')) {
                fs.writeFileSync(path.join(sessionPath, safeName), content, 'utf-8');
            }
        }
        const node = await getOrCreateSocket(nodeId, phoneNumber);
        return res.json({
            success: true,
            status: node.status,
            phoneNumber: node.phoneNumber,
            registered: node.sock?.authState?.creds?.registered || false
        });
    } catch (err) {
        return res.status(500).json({ error: 'Failed to restore session: ' + err.message });
    }
});

/** Sends text, or media ({ buffer, mimeType, fileName }) with the text as caption, to clean digits. */
async function sendOnNode(node, cleanPhone, message, media) {
    if (!(await isOnWhatsApp(node, cleanPhone))) {
        throw Object.assign(new Error('NOT_ON_WHATSAPP'), { code: 'NOT_ON_WHATSAPP' });
    }
    const jid = `${cleanPhone}@s.whatsapp.net`;
    let sentMessage;
    if (media) {
        const { mimeType, fileName } = media;
        const mediaRef = media.file ? { url: media.file } : mediaSource(media.buffer);
        const isImage = mimeType.startsWith('image/') || /\.(jpe?g|png|webp|gif)$/i.test(fileName);
        const isVideo = mimeType.startsWith('video/') || /\.(mp4|mov|avi|mkv|3gp)$/i.test(fileName);
        const isAudio = mimeType.startsWith('audio/') || /\.(mp3|ogg|wav|m4a|aac)$/i.test(fileName);

        if (isImage) {
            sentMessage = await node.sock.sendMessage(jid, {
                image: mediaRef,
                caption: message || undefined,
                mimetype: mimeType
            });
        } else if (isVideo) {
            sentMessage = await node.sock.sendMessage(jid, {
                video: mediaRef,
                caption: message || undefined,
                mimetype: mimeType
            });
        } else if (isAudio) {
            sentMessage = await node.sock.sendMessage(jid, {
                audio: mediaRef,
                mimetype: mimeType,
                ptt: false
            });
        } else {
            sentMessage = await node.sock.sendMessage(jid, {
                document: mediaRef,
                mimetype: mimeType,
                fileName: fileName,
                caption: message || undefined
            });
        }
    }

    // If no media was sent, send as text
    if (!sentMessage) {
        sentMessage = await node.sock.sendMessage(jid, { text: message || '' });
    }

    if (sentMessage?.key?.id && sentMessage?.message) {
        rememberSent(node.id, sentMessage.key.id, sentMessage.message);
        node.pendingCatchup = true;
    }

    // Return to background presence so phone notification vibrations aren't muted
    try {
        await markUnavailable(node.sock);
    } catch (_) {}
    return sentMessage;
}

/** Wakes the node if needed and sends; throws an Error with code NOT_CONNECTED when it can't. */
async function sendMessage(nodeId, cleanPhone, text, media) {
    const node = await ensureConnected(nodeId).catch(() => null);
    if (!node || !node.sock || node.status !== 'CONNECTED') {
        const problem = nodeProblem(nodeMap.get(nodeId));
        if (problem) throw Object.assign(new Error(REFUSED_TEXT[problem]), { code: problem });
        throw Object.assign(new Error('NOT_CONNECTED'), { code: 'NOT_CONNECTED' });
    }
    return sendOnNode(node, cleanPhone, text, media);
}

// Upload a file once per campaign. Sends then name it "kirimrasa-media:<id>" instead of
// carrying the bytes for every contact, which saves the phone's data and the server's memory.
app.post('/api/media', authMiddleware, express.raw({ type: () => true, limit: '20mb' }), (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: 'File kosong', code: 'EMPTY_FILE' });
    }
    const type = (req.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const mime = /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream';
    const name = path.basename(String(req.query.name || 'file')).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200) || 'file';
    try {
        fs.mkdirSync(MEDIA_DIR, { recursive: true });
        pruneMediaDir();
        const id = crypto.createHash('sha256').update(req.body).digest('hex');
        const file = path.join(MEDIA_DIR, id);
        fs.writeFileSync(file, req.body);
        fs.writeFileSync(file + '.json', JSON.stringify({ mime, name }));
        return res.json({ id, size: req.body.length });
    } catch (err) {
        return res.status(500).json({ error: 'Gagal menyimpan file: ' + err.message });
    }
});

// 4. Send Message (Split Message Text or Media)
app.post('/api/nodes/:nodeId/send', authMiddleware, async (req, res) => {
    const { nodeId } = req.params;
    const { recipient, message, media } = req.body;

    if (!recipient) {
        return res.status(400).json({ error: 'recipient phone number is required' });
    }

    const node = await ensureConnected(nodeId).catch(() => null);
    if (!node || !node.sock || node.status !== 'CONNECTED') {
        const problem = nodeProblem(nodeMap.get(nodeId));
        if (problem) {
            return res.status(409).json({ error: REFUSED_TEXT[problem], code: problem });
        }
        return res.status(400).json({
            error: `Node ${nodeId} belum terhubung ke WhatsApp. Silakan hubungkan dulu.`,
            code: 'NOT_CONNECTED'
        });
    }

    const cleanPhone = normalizePhone(recipient);

    try {
        let mediaPayload = null;

        // Check if media is present
        const mediaList = Array.isArray(media) ? media.filter(m => m && (typeof m === 'object' || !m.startsWith('dummy://'))) : [];

        if (mediaList.length > 0) {
            const firstMedia = mediaList[0];
            let mediaBuffer = null;
            let mimeType = 'application/octet-stream';
            let fileName = 'file_' + Date.now();
            let uploadedFile = null;

            if (typeof firstMedia === 'string') {
                if (firstMedia.startsWith('kirimrasa-media:')) {
                    const up = uploadedMedia(firstMedia.slice('kirimrasa-media:'.length));
                    if (!up) throw Object.assign(new Error('MEDIA_GONE'), { code: 'MEDIA_GONE' });
                    uploadedFile = up.file;
                    mimeType = up.mime;
                    fileName = up.name;
                } else if (firstMedia.startsWith('http://') || firstMedia.startsWith('https://')) {
                    const fetchRes = await fetch(firstMedia);
                    mediaBuffer = Buffer.from(await fetchRes.arrayBuffer());
                    mimeType = fetchRes.headers.get('content-type') || mimeType;
                    try {
                        const parsedUrl = new URL(firstMedia);
                        fileName = path.basename(parsedUrl.pathname) || fileName;
                    } catch (_) {}
                } else if (firstMedia.startsWith('data:')) {
                    const commaIdx = firstMedia.indexOf(',');
                    if (commaIdx !== -1) {
                        const metaPart = firstMedia.substring(5, commaIdx);
                        const base64Data = firstMedia.substring(commaIdx + 1);
                        mediaBuffer = Buffer.from(base64Data, 'base64');

                        const metaTokens = metaPart.split(';');
                        if (metaTokens[0] && !metaTokens[0].includes('=')) {
                            mimeType = metaTokens[0].trim();
                        }
                        for (const tok of metaTokens) {
                            if (tok.startsWith('name=')) {
                                try {
                                    fileName = decodeURIComponent(tok.substring(5));
                                } catch (_) {
                                    fileName = tok.substring(5);
                                }
                            }
                        }
                    }
                }
            } else if (typeof firstMedia === 'object' && firstMedia !== null) {
                const rawB64 = (firstMedia.data || firstMedia.base64 || '').replace(/^data:.*?;base64,/, '');
                if (rawB64) {
                    mediaBuffer = Buffer.from(rawB64, 'base64');
                }
                if (firstMedia.mimetype) mimeType = firstMedia.mimetype;
                if (firstMedia.fileName || firstMedia.name) fileName = firstMedia.fileName || firstMedia.name;
            }

            if (uploadedFile) {
                mediaPayload = { file: uploadedFile, mimeType, fileName };
            } else if (mediaBuffer && mediaBuffer.length > 0) {
                mediaPayload = { buffer: mediaBuffer, mimeType, fileName };
            }
        }

        const sentMessage = await sendOnNode(node, cleanPhone, message, mediaPayload);

        return res.json({
            success: true,
            messageId: sentMessage?.key?.id || `msg-${Date.now()}`,
            timestamp: Date.now(),
            restrictedUntil: restrictedUntil(node)
        });
    } catch (err) {
        if (err.code === 'MEDIA_GONE') {
            return res.status(410).json({ error: 'File lampiran sudah tidak ada di server. Unggah ulang.', code: 'MEDIA_GONE' });
        }
        if (err.code === 'NOT_ON_WHATSAPP') {
            return res.status(422).json({ error: 'Nomor ini tidak terdaftar di WhatsApp', code: 'NOT_ON_WHATSAPP' });
        }
        logger.error({ err: err.message, recipient }, 'Gagal mengirim pesan');
        return res.status(500).json({
            error: 'Gagal mengirim pesan: ' + (err.message || err)
        });
    }
});

// 5. Send Typing Presence
app.post('/api/nodes/:nodeId/presence', authMiddleware, async (req, res) => {
    const { nodeId } = req.params;
    const { recipient, durationMs } = req.body;

    const node = await ensureConnected(nodeId).catch(() => null);
    if (!node || !node.sock || node.status !== 'CONNECTED') {
        return res.json({ success: true, warning: 'Node not connected, presence skipped' });
    }

    try {
        const cleanPhone = normalizePhone(recipient || '');
        const jid = `${cleanPhone}@s.whatsapp.net`;
        await node.sock.sendPresenceUpdate('composing', jid);
        if (durationMs && durationMs > 0) {
            await delay(Math.min(durationMs, 8000));
            await node.sock.sendPresenceUpdate('paused', jid);
        }
        await markUnavailable(node.sock);
        return res.json({ success: true });
    } catch (_) {
        return res.json({ success: true });
    }
});

// 6. Disconnect / Logout
app.post('/api/nodes/:nodeId/disconnect', authMiddleware, async (req, res) => {
    const { nodeId } = req.params;
    await disconnectNode(nodeId);
    return res.json({ success: true, message: `Node ${nodeId} diputuskan dan sesi dihapus` });
});

/** Logs out, deletes the session and tells WebSocket listeners. */
async function disconnectNode(nodeId) {
    const node = await ensureConnected(nodeId).catch(() => null) || nodeMap.get(nodeId);
    if (node) clearTimeout(node.idleTimer);

    try {
        if (node?.sock) {
            await node.sock.logout().catch(() => {});
            node.sock.end(new Error('Manual disconnect'));
        }
    } catch (_) {}

    const sessionPath = path.join(SESSIONS_DIR, `node_${nodeId}`);
    try {
        fs.rmSync(sessionPath, { recursive: true, force: true });
    } catch (_) {}

    nodeMap.delete(nodeId);
    broadcastStatus(nodeId, 'DISCONNECTED');
}

// WebSocket Server for real-time status updates
server.on('upgrade', (request, socket, head) => {
    const pathname = request.url ? new URL(request.url, `http://${request.headers.host}`).pathname : '';
    const match = pathname.match(/^\/ws\/nodes\/([a-zA-Z0-9_\-]+)$/);

    if (match && !isAuthorized(request.headers, request.socket.remoteAddress)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
    } else if (match) {
        const nodeId = match[1];
        wss.handleUpgrade(request, socket, head, (ws) => {
            let node = nodeMap.get(nodeId);
            if (!node) {
                node = { wsClients: new Set(), status: hasRegisteredCreds(nodeId) ? 'STANDBY' : 'DISCONNECTED' };
                nodeMap.set(nodeId, node);
            }
            node.wsClients.add(ws);

            // Send current status immediately on connect
            ws.send(JSON.stringify({ nodeId, status: node.status, timestamp: Date.now() }));

            ws.on('close', () => {
                node.wsClients.delete(ws);
            });
        });
    } else {
        socket.destroy();
    }
});

// Start Server
server.listen(PORT, '0.0.0.0', () => {
    console.log(`=================================================`);
    console.log(`🚀 WA Bulk Gateway running on port ${PORT}`);
    console.log(`📡 Health Check: http://localhost:${PORT}/`);
    console.log(`⚡ API Authentication: ${API_KEY ? 'Active' : 'Disabled (Open)'}`);
    console.log(`=================================================`);
});
