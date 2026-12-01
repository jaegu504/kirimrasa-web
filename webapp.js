'use strict';

// Kirimrasa web version: static UI from web/ and the cookie-authenticated JSON API under
// /app/api (contract: WEB_API.md). Mounted by server.js when APP_PASSWORD or API_KEY is set.

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createStore, writeAtomic } = require('./lib/store');
const C = require('./lib/contacts');
const M = require('./lib/message');
const T = require('./lib/tracking');
const { version } = require('./package.json');

const ACCOUNTS = ['personal', 'business'];
const TONES = ['friendly', 'heartfelt', 'casual', 'polite', 'shorter', 'max_variance'];
const COOKIE = 'kr_session';
const SESSION_MS = 30 * 24 * 3600 * 1000;
const ACTIVE = ['running', 'paused', 'cooling'];
const UPLOAD_ID = /^[a-f0-9]{32}$/;
const MAX_FAILS = 5;
const CATCHUP_EVERY_MS = 30 * 60000;
const RELATIONSHIPS = ['OLD_FRIEND', 'NETWORK', 'PROSPECT'];

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
const fail = (res, status, code) => res.status(status).json({ error: code, code });
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function mount(app, gateway) {
    // The Kirimrasa Android app links WhatsApp as node-personal-01 / node-business-02 on this same
    // gateway; the web app and Sapa call those accounts personal / business. When only the app's
    // session is logged in, use it, so a WhatsApp linked in the app needs no second pairing here.
    const ANDROID_NODE = { personal: 'node-personal-01', business: 'node-business-02' };
    const readCreds = id => {
        try {
            return JSON.parse(fs.readFileSync(path.join(gateway.SESSIONS_DIR, `node_${id}`, 'creds.json'), 'utf8'));
        } catch (_) {
            return null;
        }
    };
    const hasCreds = id => readCreds(id)?.registered === true;
    // Accounts that borrow a session already logged in on this server (found by phone number when pairing),
    // e.g. the same WhatsApp the Kirimrasa app linked. Kept in DATA_DIR/links.json.
    let links = {};
    const nodeFor = id => {
        if (links[id] && hasCreds(links[id])) return links[id];
        return ANDROID_NODE[id] && !hasCreds(id) && hasCreds(ANDROID_NODE[id]) ? ANDROID_NODE[id] : id;
    };
    /** A logged-in session on this server for that phone (digits with country code), or null. */
    const nodeWithPhone = phone => {
        let dirs = [];
        try {
            dirs = fs.readdirSync(gateway.SESSIONS_DIR).filter(d => d.startsWith('node_'));
        } catch (_) {}
        for (const d of dirs) {
            const creds = readCreds(d.slice(5));
            if (creds?.registered && (creds.me?.id || '').split(/[:@]/)[0] === phone) return d.slice(5);
        }
        return null;
    };
    const gw = {
        ...gateway,
        nodeStatus: id => gateway.nodeStatus(nodeFor(id)),
        ensureConnected: id => gateway.ensureConnected(nodeFor(id)),
        sendMessage: (id, ...rest) => gateway.sendMessage(nodeFor(id), ...rest),
        disconnectNode: id => gateway.disconnectNode(nodeFor(id)),
        // requestPairing stays as is: a new link from the web is stored under personal / business
    };
    // A gateway without APP_PASSWORD (the Kirimrasa app's own server) logs in with its API_KEY.
    const PASSWORD = process.env.APP_PASSWORD || process.env.API_KEY;
    const SECRET = crypto.createHash('sha256').update(`${process.env.API_KEY || ''}\0${PASSWORD}`).digest();
    const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
    const LINKS_FILE = path.join(DATA_DIR, 'links.json');
    try {
        links = JSON.parse(fs.readFileSync(LINKS_FILE, 'utf8')) || {};
    } catch (_) {}
    const saveLinks = () => {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        writeAtomic(LINKS_FILE, JSON.stringify(links));
    };
    const UPLOADS = path.join(DATA_DIR, 'uploads');
    const AI_URL = process.env.AI_URL || 'https://kirimrasa.jaegu108.workers.dev';
    fs.mkdirSync(UPLOADS, { recursive: true });
    const db = createStore(DATA_DIR);

    // Render terminates TLS one hop in front: req.secure / req.ip come from X-Forwarded-*
    app.set('trust proxy', 1);

    // ---------- state ----------
    const DEFAULT_SETTINGS = {
        language: 'id',
        theme: 'system',
        defaultCountry: process.env.DEFAULT_COUNTRY === '90' ? '90' : '62',
        antiBan: M.normalizeAntiBan({}),
        aiTone: 'friendly',
        defaults: { company: '', custom1: '' },
        personalMessages: false,
        trackReplies: true
    };
    const sanitizeSettings = s => ({
        language: s.language === 'tr' ? 'tr' : 'id',
        theme: ['system', 'light', 'dark'].includes(s.theme) ? s.theme : 'system',
        defaultCountry: ['62', '90'].includes(String(s.defaultCountry)) ? String(s.defaultCountry) : DEFAULT_SETTINGS.defaultCountry,
        antiBan: M.normalizeAntiBan(isObj(s.antiBan) ? s.antiBan : {}),
        aiTone: TONES.includes(s.aiTone) ? s.aiTone : 'friendly',
        defaults: { company: str(s.defaults?.company), custom1: str(s.defaults?.custom1) },
        personalMessages: s.personalMessages === true,
        trackReplies: s.trackReplies !== false
    });
    const cleanBubbles = list => (Array.isArray(list) ? list : []).slice(0, 5).map(b => str(b, 4096));
    const sanitizeDraft = d => {
        const bubbles = cleanBubbles(d.bubbles);
        const attachments = (Array.isArray(d.attachments) ? d.attachments : []).slice(0, 20)
            .filter(a => isObj(a) && UPLOAD_ID.test(a.uploadId))
            .map(a => ({
                uploadId: a.uploadId,
                name: str(a.name),
                mime: str(a.mime, 100),
                size: Number(a.size) || 0,
                bubbleIndex: Number.isInteger(a.bubbleIndex) && a.bubbleIndex >= -1 ? a.bubbleIndex : 0
            }));
        const account = ['personal', 'business', 'dual'].includes(d.account) ? d.account : 'personal';
        // Per-relationship texts (Pesan personal); attachments stay shared
        const templates = {};
        for (const k of RELATIONSHIPS) if (Array.isArray(d.templates?.[k])) templates[k] = cleanBubbles(d.templates[k]);
        return { bubbles: bubbles.length ? bubbles : [''], attachments, account, byRelationship: d.byRelationship === true, templates };
    };

    let settings = sanitizeSettings({ ...DEFAULT_SETTINGS, ...db.read('settings.json', {}) });
    let contacts = db.read('contacts.json', []);
    contacts.forEach(c => { c.relationship = c.relationship || ''; c.context = c.context || ''; }); // fields added later
    let draft = sanitizeDraft(db.read('draft.json', {}));
    let campaign = db.read('campaign.json', null);
    let history = db.read('campaigns.json', []); // earlier campaigns, newest first, kept for tracking until purged
    let rt = null; // runtime of the active campaign: { paused, stopped, wake, onResume }
    if (campaign && ACTIVE.includes(campaign.state)) {
        // A restart shows the last state but does not resume sending
        campaign.state = 'stopped';
        Object.assign(campaign, { phase: null, current: null, nextAt: null, finishedAt: Date.now() });
        campaign.items.forEach(i => { if (i.status === 'sending' || i.status === 'typing') i.status = 'pending'; });
        db.write('campaign.json', campaign);
    }

    const saveContacts = () => db.write('contacts.json', contacts);
    const sortedContacts = () => [...contacts].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    // ---------- auth ----------
    const sign = payload => crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
    const sameSecret = (a, b) => crypto.timingSafeEqual(
        crypto.createHash('sha256').update(String(a)).digest(),
        crypto.createHash('sha256').update(String(b)).digest()
    );
    const readCookie = req => {
        for (const part of (req.headers.cookie || '').split(';')) {
            const [k, ...v] = part.trim().split('=');
            if (k === COOKIE) return v.join('=');
        }
        return '';
    };
    const loggedIn = req => {
        const [exp, sig] = readCookie(req).split('.');
        return !!exp && !!sig && sameSecret(sig, sign(exp)) && Number(exp) > Date.now();
    };
    const fails = new Map(); // ip -> failed login or Bearer timestamps within the last minute
    const lockedOut = ip => (fails.get(ip) || []).filter(t => Date.now() - t < 60000).length >= MAX_FAILS;
    const noteFail = ip => {
        if (fails.size > 10000) fails.clear();
        fails.set(ip, [...(fails.get(ip) || []).filter(t => Date.now() - t < 60000), Date.now()]);
    };
    const API_KEY = (process.env.API_KEY || '').trim();
    const bearer = req => ((req.headers.authorization || '').match(/^Bearer\s+(.+)$/i)?.[1] || '').trim();

    // ---------- router ----------
    const api = express.Router();
    const json = express.json({ limit: '256kb' });
    const bigJson = express.json({ limit: '10mb' }); // a reviewed campaign carries every recipient's final text
    api.use((req, res, next) => (req.path === '/uploads' || req.path === '/contacts/import' ? next()
        : req.path === '/campaign' && req.method === 'POST' ? bigJson(req, res, next) : json(req, res, next)));

    api.post('/login', (req, res) => {
        const now = Date.now();
        const ip = req.ip || '';
        if (lockedOut(ip)) return fail(res, 429, 'TOO_MANY_TRIES');
        if (!sameSecret(str(req.body?.password, 1000), PASSWORD)) {
            noteFail(ip);
            return fail(res, 401, 'BAD_PASSWORD');
        }
        fails.delete(ip);
        const exp = String(now + SESSION_MS);
        res.cookie(COOKIE, `${exp}.${sign(exp)}`, {
            httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: SESSION_MS, path: '/'
        });
        res.json({ ok: true });
    });

    api.post('/logout', (req, res) => {
        res.clearCookie(COOKIE, { httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/' });
        res.json({ ok: true });
    });

    // Cookie session, or "Authorization: Bearer <APP_PASSWORD or API_KEY>" for apps (Sapa) without
    // cookies. A Bearer header is checked on its own and counts toward the same per-IP lockout.
    api.use((req, res, next) => {
        const token = bearer(req);
        if (!token) return loggedIn(req) ? next() : fail(res, 401, 'LOGIN_REQUIRED');
        const ip = req.ip || '';
        if (lockedOut(ip)) return fail(res, 429, 'TOO_MANY_TRIES');
        if (sameSecret(token, PASSWORD) || (API_KEY && sameSecret(token, API_KEY))) {
            fails.delete(ip);
            return next();
        }
        noteFail(ip);
        return fail(res, 401, 'BAD_TOKEN');
    });

    api.get('/me', (req, res) => res.json({ ok: true, version }));

    // ---------- update check ----------
    // Render tells the server which commit it runs; GitHub says how far that is behind main.
    // Cached for an hour (GitHub allows 60 unauthenticated calls per hour per IP).
    const UPDATE_REPO = process.env.UPDATE_REPO || 'jaegu504/kirimrasa-web';
    let updateCache = { at: 0, data: null };
    api.get('/update', wrap(async (req, res) => {
        const commit = process.env.RENDER_GIT_COMMIT;
        const service = process.env.RENDER_SERVICE_ID;
        const dashboardUrl = service ? `https://dashboard.render.com/web/${service}` : 'https://dashboard.render.com';
        if (!commit) return res.json({ available: false, behind: 0, dashboardUrl });
        if (!updateCache.data || Date.now() - updateCache.at > 60 * 60 * 1000) {
            try {
                const r = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/compare/${commit}...main`, {
                    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'kirimrasa-web' },
                    signal: AbortSignal.timeout(8000)
                });
                if (!r.ok) throw new Error('GitHub ' + r.status);
                const j = await r.json();
                updateCache = { at: Date.now(), data: { behind: j.ahead_by || 0 } };
            } catch (err) {
                gw.logger.warn({ err: err.message }, 'Update check failed');
                if (!updateCache.data) return res.json({ available: false, behind: 0, dashboardUrl });
            }
        }
        const behind = updateCache.data.behind;
        res.json({ available: behind > 0, behind, dashboardUrl });
    }));

    // ---------- accounts ----------
    const linked = id => gw.nodeStatus(id).registered;
    const credsPhone = id => {
        try {
            const creds = JSON.parse(fs.readFileSync(path.join(gw.SESSIONS_DIR, `node_${nodeFor(id)}`, 'creds.json'), 'utf8'));
            return (creds?.me?.id || '').split(/[:@]/)[0] || null;
        } catch (_) {
            return null;
        }
    };
    const checkAccount = (req, res, next) => (ACCOUNTS.includes(req.params.id) ? next() : fail(res, 404, 'UNKNOWN_ACCOUNT'));

    api.get('/accounts', (req, res) => {
        res.json(ACCOUNTS.map(id => {
            const s = gw.nodeStatus(id);
            const status = !s.registered && s.status === 'CONNECTING' ? 'PAIRING' : s.status;
            return { id, status, phone: s.phoneNumber || (s.registered ? credsPhone(id) : null) || null };
        }));
    });

    api.post('/accounts/:id/pair', checkAccount, wrap(async (req, res) => {
        const phone = C.normalizePhone(req.body?.phone, settings.defaultCountry);
        if (!phone) return fail(res, 400, 'INVALID_PHONE');
        if (linked(req.params.id)) return fail(res, 409, 'ALREADY_CONNECTED');
        // This number is already logged in on this server (for example in the Kirimrasa app): use that session
        const node = nodeWithPhone(phone);
        if (node) {
            links[req.params.id] = node;
            saveLinks();
            return res.json({ linked: true, phone });
        }
        let result;
        try {
            result = await gw.requestPairing(req.params.id, phone);
        } catch (err) {
            gw.logger.error({ err: err.message }, 'Web pairing failed');
            return fail(res, 500, 'PAIR_FAILED');
        }
        if (result.alreadyConnected) return fail(res, 409, 'ALREADY_CONNECTED');
        res.json({ code: result.code });
    }));

    api.post('/accounts/:id/check', checkAccount, wrap(async (req, res) => {
        // No saved login: nothing to wake, and opening a socket here would end a pairing in progress
        if (!linked(req.params.id)) return res.json({ ready: false });
        const node = await gw.ensureConnected(req.params.id).catch(() => null);
        res.json({ ready: !!node });
    }));

    api.post('/accounts/:id/disconnect', checkAccount, wrap(async (req, res) => {
        // A borrowed session belongs to someone else (the Kirimrasa app): only drop the link, never log it out
        if (links[req.params.id]) {
            delete links[req.params.id];
            saveLinks();
            return res.json({ ok: true });
        }
        if (nodeFor(req.params.id) !== req.params.id) return fail(res, 409, 'SHARED_SESSION');
        await gw.disconnectNode(req.params.id);
        res.json({ ok: true });
    }));

    // ---------- contacts ----------
    const findContact = (req, res, next) => {
        req.contact = contacts.find(c => c.id === req.params.id);
        return req.contact ? next() : fail(res, 404, 'NOT_FOUND');
    };

    api.get('/contacts', (req, res) => res.json(sortedContacts()));

    api.get('/contacts/export', (req, res) => {
        res.type('text/csv; charset=utf-8');
        res.set('Content-Disposition', 'attachment; filename="kirimrasa-contacts.csv"');
        res.send('﻿' + C.exportCsv(sortedContacts())); // BOM so Excel reads UTF-8
    });

    api.post('/contacts/import', express.text({ type: () => true, limit: '2mb' }), (req, res) => {
        if (typeof req.body !== 'string' || !req.body.trim()) return fail(res, 400, 'EMPTY_FILE');
        const result = C.importCsv(contacts, req.body, settings.defaultCountry);
        saveContacts();
        res.json(result);
    });

    api.post('/contacts', (req, res) => {
        const phone = C.normalizePhone(req.body?.phone, settings.defaultCountry);
        if (!phone) return fail(res, 400, 'INVALID_PHONE');
        const name = str(req.body?.name).trim();
        const nickname = str(req.body?.nickname).trim();
        const existing = contacts.find(c => c.phone === phone);
        if (existing) { // merged by phone, never overwriting what the user set
            if (!existing.nickname && nickname) existing.nickname = nickname;
            if ((!existing.name || existing.name === existing.phone) && name) existing.name = name;
            saveContacts();
            return res.json(existing);
        }
        const contact = C.makeContact({ name, phone, nickname });
        contacts.push(contact);
        saveContacts();
        res.json(contact);
    });

    api.post('/contacts/select', (req, res) => {
        const { ids, tag } = req.body || {};
        const targets = Array.isArray(ids) ? contacts.filter(c => ids.includes(c.id))
            : typeof tag === 'string' ? contacts.filter(c => c.tags.includes(tag))
                : contacts;
        targets.forEach(c => { c.selected = req.body?.selected === true; });
        saveContacts();
        res.json({ count: targets.length });
    });

    api.patch('/contacts/:id', findContact, (req, res) => {
        const b = req.body || {};
        const c = req.contact;
        for (const k of ['nickname', 'company', 'custom1']) if (typeof b[k] === 'string') c[k] = str(b[k]).trim();
        if (typeof b.context === 'string') c.context = str(b.context, 1000).trim();
        if (b.relationship !== undefined) {
            const rel = C.parseRelationship(b.relationship);
            if (rel === null) return fail(res, 400, 'BAD_RELATIONSHIP');
            c.relationship = rel;
        }
        if (Array.isArray(b.tags)) c.tags = [...new Set(b.tags.map(t => str(t, 50).trim()).filter(Boolean))].slice(0, 50);
        if (typeof b.selected === 'boolean') c.selected = b.selected;
        saveContacts();
        res.json(c);
    });

    api.delete('/contacts/:id', findContact, (req, res) => {
        contacts = contacts.filter(c => c !== req.contact);
        saveContacts();
        res.json({ ok: true });
    });

    api.delete('/contacts', (req, res) => {
        contacts = [];
        saveContacts();
        res.json({ ok: true });
    });

    // ---------- uploads ----------
    const uploadPath = id => path.join(UPLOADS, id); // callers check UPLOAD_ID first, so no traversal
    const readMeta = id => {
        try { return JSON.parse(fs.readFileSync(uploadPath(id) + '.json', 'utf8')); } catch (_) { return null; }
    };
    const checkUpload = (req, res, next) => {
        req.meta = UPLOAD_ID.test(req.params.id) ? readMeta(req.params.id) : null;
        return req.meta ? next() : fail(res, 404, 'NOT_FOUND');
    };

    api.post('/uploads', express.raw({ type: () => true, limit: '16mb' }), (req, res) => {
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) return fail(res, 400, 'EMPTY_FILE');
        const id = crypto.randomBytes(16).toString('hex');
        const name = path.basename(str(req.query.name, 300)).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200) || 'file';
        const type = (req.get('content-type') || '').split(';')[0].trim().toLowerCase();
        const meta = { id, name, mime: /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream', size: req.body.length };
        writeAtomic(uploadPath(id), req.body);
        writeAtomic(uploadPath(id) + '.json', JSON.stringify(meta));
        res.json(meta);
    });

    api.get('/uploads/:id', checkUpload, (req, res) => {
        const { mime, name } = req.meta;
        const inline = /^(image|video|audio)\//.test(mime) || mime === 'application/pdf';
        res.set({
            'Content-Type': mime,
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': 'sandbox', // an uploaded HTML/SVG file can't run script on our origin
            'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`
        });
        res.sendFile(uploadPath(req.params.id));
    });

    api.delete('/uploads/:id', checkUpload, (req, res) => {
        fs.rmSync(uploadPath(req.params.id), { force: true });
        fs.rmSync(uploadPath(req.params.id) + '.json', { force: true });
        res.json({ ok: true });
    });

    // ---------- AI ----------
    api.post('/ai/rewrite', wrap(async (req, res) => {
        const message = str(req.body?.message, 4000);
        if (!message.trim()) return fail(res, 400, 'EMPTY_MESSAGE');
        const tone = TONES.includes(req.body?.tone) ? req.body.tone : settings.aiTone;
        const maxBubbles = Math.min(5, Math.max(1, parseInt(req.body?.maxBubbles, 10) || 3));
        let data;
        try {
            const r = await fetch(AI_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ message, prompt: message, tone, maxBubbles, language: settings.language === 'tr' ? 'TR' : 'ID' }),
                signal: AbortSignal.timeout(45000)
            });
            if (!r.ok) return fail(res, 503, 'AI_BUSY');
            data = await r.json().catch(() => null);
        } catch (_) {
            return fail(res, 503, 'AI_BUSY');
        }
        const bubbles = M.validateAiBubbles(message, data?.bubbles, maxBubbles);
        return bubbles ? res.json({ bubbles }) : fail(res, 502, 'AI_INVALID');
    }));

    // ---------- settings & draft ----------
    api.get('/settings', (req, res) => res.json(settings));
    api.put('/settings', (req, res) => {
        const b = isObj(req.body) ? req.body : {};
        settings = sanitizeSettings({
            ...settings,
            ...b,
            antiBan: { ...settings.antiBan, ...(isObj(b.antiBan) ? b.antiBan : {}) },
            defaults: { ...settings.defaults, ...(isObj(b.defaults) ? b.defaults : {}) }
        });
        db.write('settings.json', settings);
        res.json(settings);
    });

    api.get('/draft', (req, res) => res.json(draft));
    api.put('/draft', (req, res) => {
        draft = sanitizeDraft(isObj(req.body) ? req.body : {});
        db.write('draft.json', draft);
        res.json(draft);
    });

    // ---------- campaign ----------
    const view = (c = campaign) => {
        if (!c) {
            return { id: null, title: null, state: 'idle', total: 0, sent: 0, failed: 0, current: null, phase: null, nextAt: null, items: [] };
        }
        const { spec, ...pub } = c;
        return { ...pub, items: c.items.map(({ msgIds, ...i }) => i) };
    };
    const allCampaigns = () => (campaign ? [campaign, ...history] : history);
    let index = null; // T.buildIndex cache for receipts and replies; dropped whenever items change
    const lookup = () => (index = index || T.buildIndex(allCampaigns()));
    const persist = () => {
        campaign.finishedAt = ['done', 'stopped'].includes(campaign.state) ? campaign.finishedAt || Date.now() : null;
        T.recount(campaign);
        index = null;
        db.write('campaign.json', campaign);
    };
    const saveHistory = () => { index = null; db.write('campaigns.json', history); };
    const persistAll = () => { if (campaign) persist(); saveHistory(); };
    const title = () => {
        const parts = Object.fromEntries(new Intl.DateTimeFormat(settings.language === 'tr' ? 'tr-TR' : 'id-ID', {
            day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
            timeZone: process.env.TZ || (settings.defaultCountry === '90' ? 'Europe/Istanbul' : 'Asia/Jakarta')
        }).formatToParts(new Date()).map(p => [p.type, p.value]));
        return `Broadcast ${parts.day} ${parts.month.replace('.', '')} ${parts.hour}:${parts.minute}`;
    };

    api.get('/campaign', (req, res) => res.json(view()));
    api.get('/campaign/:id', (req, res) => {
        const c = allCampaigns().find(x => x.id === req.params.id);
        return c ? res.json(view(c)) : fail(res, 404, 'NO_CAMPAIGN');
    });
    api.get('/replies', (req, res) => res.json(T.listReplies(allCampaigns(), Number(req.query.since) || 0)));

    api.post('/campaign', (req, res) => {
        if (campaign && ACTIVE.includes(campaign.state)) return fail(res, 409, 'CAMPAIGN_RUNNING');
        const spec = sanitizeDraft(isObj(req.body) ? req.body : {});
        if (req.body?.recipients === undefined && spec.bubbles.every(b => !b.trim()) && spec.attachments.length === 0) return fail(res, 400, 'EMPTY_MESSAGE');
        if (spec.attachments.some(a => !readMeta(a.uploadId))) return fail(res, 400, 'UPLOAD_MISSING');
        const ids = req.body?.contactIds;
        const all = sortedContacts();
        const selected = all.filter(c => c.selected);
        let targets = Array.isArray(ids) ? all.filter(c => ids.includes(c.id)) : (selected.length ? selected : all);
        // "Tinjau per orang": the reviewed final text per person, sent exactly as reviewed
        let locked = null;
        const raw = req.body?.recipients;
        // Direct recipients from another app (Sapa): phone and final text given, no server contact
        const direct = Array.isArray(raw) && raw.length > 0 && raw.every(r => isObj(r) && r.contactId === undefined);
        if (direct) {
            const d = M.sanitizeDirect(raw, p => C.normalizePhone(p, settings.defaultCountry));
            if (!d.list) return res.status(400).json({ error: d.code, code: d.code, ...(d.ref ? { ref: d.ref } : {}) });
            locked = new Map(d.list.map(r => [r.ref, r.bubbles]));
            targets = d.list.map(r => ({ id: r.ref, ref: r.ref, name: r.name, phone: r.phone })); // id = ref keys `locked`
            if (spec.attachments.length === 0 && d.list.every(r => r.bubbles.every(x => !x.trim()))) return fail(res, 400, 'EMPTY_MESSAGE');
        } else if (raw !== undefined) {
            locked = M.sanitizeRecipients(req.body.recipients, new Set(contacts.map(c => c.id)));
            if (!locked) return fail(res, 400, 'BAD_RECIPIENTS');
            targets = [...locked.keys()].map(id => contacts.find(c => c.id === id));
            if (targets.length && spec.attachments.length === 0 && [...locked.values()].every(b => b.every(x => !x.trim()))) return fail(res, 400, 'EMPTY_MESSAGE');
        }
        if (targets.length === 0) return fail(res, 400, 'NO_CONTACTS');
        const usable = spec.account === 'dual' ? ACCOUNTS.some(linked) : linked(spec.account);
        if (!usable) return fail(res, 400, 'NOT_CONNECTED');

        if (!direct) {
            draft = spec; // kept as "last sent" so the composer reopens with it
            db.write('draft.json', draft);
        }
        if (campaign) {
            const { spec: _old, ...done } = campaign; // the locked texts are not needed any more
            history = [{ ...done, finishedAt: done.finishedAt || Date.now() }, ...history].slice(0, 50);
            saveHistory();
        }
        campaign = {
            id: 'c_' + crypto.randomBytes(6).toString('hex'),
            title: title(),
            state: 'running', total: 0, sent: 0, failed: 0, current: null, phase: null, nextAt: null,
            createdAt: Date.now(),
            items: targets.map((c, idx) => ({
                id: `i_${idx}`,
                ref: c.ref || null,
                contactId: c.ref ? null : c.id,
                name: c.name.replace(/\(.*?\)/g, '').trim() || c.phone,
                phone: c.phone,
                status: 'pending', error: null, sentAt: null,
                account: spec.account === 'dual' ? ACCOUNTS[idx % 2] : spec.account
            })),
            spec: locked ? { ...spec, locked: Object.fromEntries(targets.map((c, idx) => [`i_${idx}`, locked.get(c.id)])) } : spec
        };
        persist();
        startRun();
        res.json({ id: campaign.id });
    });

    api.post('/campaign/pause', (req, res) => {
        if (!campaign) return fail(res, 404, 'NO_CAMPAIGN');
        if (rt && ['running', 'cooling'].includes(campaign.state)) {
            rt.paused = true;
            campaign.state = 'paused';
            campaign.nextAt = null;
            if (rt.wake) rt.wake();
            persist();
        }
        res.json(view());
    });

    api.post('/campaign/resume', (req, res) => {
        if (!campaign) return fail(res, 404, 'NO_CAMPAIGN');
        if (rt && campaign.state === 'paused') resume();
        res.json(view());
    });

    api.post('/campaign/stop', (req, res) => {
        if (!campaign) return fail(res, 404, 'NO_CAMPAIGN');
        if (rt && ACTIVE.includes(campaign.state)) {
            rt.stopped = true;
            Object.assign(campaign, { state: 'stopped', phase: null, current: null, nextAt: null });
            if (rt.wake) rt.wake();
            if (rt.onResume) rt.onResume();
            persist();
        }
        res.json(view());
    });

    api.post('/campaign/retry-failed', (req, res) => {
        if (!campaign) return fail(res, 404, 'NO_CAMPAIGN');
        campaign.items.forEach(i => { if (i.status === 'failed') Object.assign(i, { status: 'pending', error: null }); });
        if (rt && ACTIVE.includes(campaign.state)) {
            if (rt.paused) resume();
        } else {
            campaign.state = 'running';
            startRun();
        }
        persist();
        res.json(view());
    });

    function resume() {
        rt.paused = false;
        campaign.pauseReason = null;
        campaign.state = campaign.phase === 'cooldown' ? 'cooling' : 'running';
        if (rt.onResume) rt.onResume();
        persist();
    }

    function startRun() {
        const c = campaign;
        const r = { paused: false, stopped: false, wake: null, onResume: null };
        rt = r;
        runCampaign(c, r).catch(err => {
            gw.logger.error({ err: err.message }, 'Web campaign crashed');
            if (rt === r) Object.assign(c, { state: 'stopped', phase: null, current: null, nextAt: null });
            persist();
        });
    }

    // ---------- sending loop (mirrors DispatchQueueManager) ----------
    async function runCampaign(c, r) {
        const waitResume = () => new Promise(resolve => { r.onResume = resolve; });
        // Sleeps ms; pause freezes the countdown, stop ends it at once. false = stopped.
        const hold = async ms => {
            let left = ms;
            for (;;) {
                if (r.stopped) return false;
                if (r.paused) { await waitResume(); continue; }
                const start = Date.now();
                c.nextAt = start + left;
                persist();
                let timer;
                const done = await new Promise(resolve => {
                    r.wake = () => resolve(false);
                    timer = setTimeout(() => resolve(true), left);
                });
                clearTimeout(timer);
                r.wake = null;
                if (done) { c.nextAt = null; return true; }
                left = Math.max(0, left - (Date.now() - start));
            }
        };
        const setPhase = phase => {
            c.phase = phase;
            if (!r.paused && !r.stopped) c.state = phase === 'cooldown' ? 'cooling' : 'running';
            persist();
        };
        const typing = async (account, phone, ms, presence) => {
            const node = presence ? await gw.ensureConnected(account).catch(() => null) : null;
            const jid = `${phone}@s.whatsapp.net`;
            try { if (node?.sock) await node.sock.sendPresenceUpdate('composing', jid); } catch (_) {}
            const ok = await hold(ms);
            try {
                if (node?.sock) {
                    await node.sock.sendPresenceUpdate('paused', jid);
                    await gw.markUnavailable(node.sock);
                }
            } catch (_) {}
            return ok;
        };
        // Keeps the WhatsApp message ids so delivery/read receipts can be matched to the item
        const keepId = (ids, sent) => {
            if (sent?.key?.id) { ids.push(sent.key.id); index = null; }
            return sent;
        };
        const sendStep = async (account, phone, step, ids) => {
            let media = null;
            if (step.attachment) {
                const meta = readMeta(step.attachment.uploadId);
                if (!meta) throw Object.assign(new Error('UPLOAD_MISSING'), { code: 'UPLOAD_MISSING' });
                media = { file: uploadPath(meta.id), mimeType: meta.mime, fileName: meta.name };
            }
            // Audio carries no caption on WhatsApp: send the bubble text first so it isn't lost
            if (media && step.text.trim() && (/^audio\//.test(media.mimeType) || /\.(mp3|ogg|wav|m4a|aac)$/i.test(media.fileName))) {
                keepId(ids, await gw.sendMessage(account, phone, step.text, null));
                return keepId(ids, await gw.sendMessage(account, phone, '', media));
            }
            return keepId(ids, await gw.sendMessage(account, phone, step.text, media));
        };

        // Pause ourselves when the account looks unhealthy, as the app does (idea from OpenWA)
        const MAX_FAILS_IN_A_ROW = 5;
        const STOP_CONTACT = ['NOT_ON_WHATSAPP', 'FORBIDDEN', 'REPLACED'];
        let failStreak = 0;
        let skipWait = false;
        let pausedForLock = null;
        const autoPause = (reason, until) => {
            r.paused = true;
            Object.assign(c, { state: 'paused', pauseReason: reason, restrictedUntil: until || null, nextAt: null });
            persist();
        };

        while (!r.stopped) {
            if (r.paused) { await waitResume(); continue; }
            const item = c.items.find(i => i.status === 'pending');
            if (!item) {
                Object.assign(c, { state: 'done', phase: null, current: null, nextAt: null });
                persist();
                return;
            }
            const ab = M.normalizeAntiBan(settings.antiBan); // live, like the app reads AntiBanSettings each round
            const processed = c.items.filter(i => ['sent', 'failed', 'skipped'].includes(i.status)).length;
            if (processed > 0 && !skipWait) {
                const cooling = processed % ab.batchSize === 0;
                setPhase(cooling ? 'cooldown' : 'waiting');
                if (!(await hold(cooling ? ab.pauseMin * 60000 : M.nextContactDelaySec(ab) * 1000))) break;
            }

            c.current = item.name;
            item.status = 'sending';
            setPhase('typing');
            const finish = (status, error) => {
                Object.assign(item, { status, error: error || null, sentAt: status === 'sent' ? Date.now() : null });
                c.current = null;
                persist();
            };
            if (!/^\d{8,15}$/.test(item.phone)) { finish('failed', 'INVALID_PHONE'); continue; }

            // Dual: use the other account when the chosen one is not linked but the other is
            const other = ACCOUNTS.find(a => a !== item.account);
            if (c.spec.account === 'dual' && !linked(item.account) && linked(other)) item.account = other;

            const contact = contacts.find(x => x.id === item.contactId) || { name: item.name };
            const vars = {
                nickname: contact.nickname || C.guessNickname(contact.name),
                company: contact.company || settings.defaults.company,
                custom1: contact.custom1 || settings.defaults.custom1
            };
            const bubbles = c.spec.locked ? c.spec.locked[item.id] || []
                : c.spec.bubbles.map(b => M.renderText(b, { ...vars, context: contact.context }, settings.language));
            const steps = M.buildSendSteps(bubbles, c.spec.attachments);
            if (steps.length === 0) { finish('failed', 'EMPTY_MESSAGE'); continue; }

            let error = null;
            let sentAny = false;
            for (let k = 0; k < steps.length; k++) {
                // 3–6 s before every bubble after the first; before the first too when typing is simulated
                if (k > 0 || ab.typingSim) {
                    setPhase('typing');
                    if (!(await typing(item.account, item.phone, M.nextBubbleDelayMs(), ab.typingSim))) break;
                }
                if (r.paused) { await waitResume(); }
                if (r.stopped) break;
                setPhase('sending');
                try {
                    await sendStep(item.account, item.phone, steps[k], item.msgIds = item.msgIds || []);
                    sentAny = true;
                } catch (err) {
                    error = err.code || err.message || 'SEND_FAILED';
                    // No WhatsApp account, or the account itself is refused: the other bubbles would fail too
                    if (STOP_CONTACT.includes(error)) break;
                }
            }
            if (r.stopped) {
                // Stopped mid-contact: untouched contacts go back to pending, half-sent ones are marked
                if (sentAny) finish('failed', 'STOPPED');
                else { item.status = 'pending'; persist(); }
                break;
            }
            // No WhatsApp on that number: skipped, not failed (retrying cannot help)
            finish(error === 'NOT_ON_WHATSAPP' ? 'skipped' : error ? 'failed' : 'sent', error);

            // A number without WhatsApp says nothing about the account, and nothing was sent to it
            skipWait = error === 'NOT_ON_WHATSAPP';
            failStreak = !error ? 0 : skipWait ? failStreak : failStreak + 1;
            const lock = gw.nodeStatus(item.account).restrictedUntil;
            let reason = null;
            if (error === 'FORBIDDEN' || error === 'REPLACED') reason = error;
            else if (lock && lock !== pausedForLock) { pausedForLock = lock; reason = 'RESTRICTED'; }
            else if (failStreak >= MAX_FAILS_IN_A_ROW) reason = 'FAILURES';
            if (reason) {
                failStreak = 0;
                autoPause(reason, lock);
            }
        }
    }

    // ---------- errors ----------
    api.use((req, res) => fail(res, 404, 'NOT_FOUND'));
    // eslint-disable-next-line no-unused-vars
    api.use((err, req, res, next) => {
        if (err.type === 'entity.too.large') return fail(res, 413, req.path === '/uploads' ? 'FILE_TOO_LARGE' : 'BODY_TOO_LARGE');
        if (err.type === 'entity.parse.failed') return fail(res, 400, 'BAD_JSON');
        gw.logger.error({ err: err.message, path: req.path }, 'Web API error');
        return fail(res, 500, 'SERVER_ERROR');
    });

    app.use(express.static(path.join(__dirname, 'web')));
    app.use('/app/api', api);

    // ---------- reply & read tracking (fed by server.js socket events) ----------
    const purge = () => {
        if (T.purgeExpired(allCampaigns())) persistAll();
    };
    // The socket closes after 2 idle minutes so the phone keeps its notifications. While a recent
    // campaign may get answers, open it briefly every 30 minutes so offline replies and receipts flow in.
    const catchUp = () => {
        for (const account of T.catchUpAccounts(allCampaigns(), settings.trackReplies)) gw.ensureConnected(account).catch(() => {});
    };
    purge();
    setInterval(() => { purge(); catchUp(); }, CATCHUP_EVERY_MS).unref();

    return {
        /** messages.upsert: replies from campaign recipients. lidToPn maps "…@lid" to a phone JID. */
        async onMessages(messages, lidToPn) {
            if (!settings.trackReplies) return;
            let changed = false;
            for (const msg of messages || []) {
                if (!msg?.key || msg.key.fromMe) continue;
                const content = T.replyContent(msg.message);
                if (!content) continue;
                const phone = await T.senderPhone(msg.key, lidToPn);
                if (phone && T.applyReply(lookup(), phone, content.text, T.toMs(msg.messageTimestamp) || Date.now())) changed = true;
            }
            if (changed) persistAll();
        },
        /** messages.update: status 3 = delivered, 4 = read, 5 = played. */
        onUpdates(updates) {
            if (!settings.trackReplies) return;
            let changed = false;
            for (const u of updates || []) {
                const status = u?.update?.status;
                if (!(status >= T.DELIVERY_ACK)) continue;
                if (T.applyReceipt(lookup(), u.key?.id, { delivered: true, read: status >= T.READ, at: Date.now() })) changed = true;
            }
            if (changed) persistAll();
        },
        /** message-receipt.update: per-user receipts with timestamps in seconds. */
        onReceipts(receipts) {
            if (!settings.trackReplies) return;
            let changed = false;
            for (const r of receipts || []) {
                const read = T.toMs(r?.receipt?.readTimestamp);
                const delivered = T.toMs(r?.receipt?.receiptTimestamp);
                if (!read && !delivered) continue;
                if (T.applyReceipt(lookup(), r.key?.id, { delivered: true, read: !!read, at: read || delivered })) changed = true;
            }
            if (changed) persistAll();
        }
    };
}

module.exports = { mount };
