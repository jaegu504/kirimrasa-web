'use strict';

// Delivery/read receipts, replies and opt-outs for campaign recipients, plus the retention and
// catch-up rules. Pure functions over campaign objects so they can be tested without WhatsApp.

const DAY = 24 * 3600 * 1000;
const REPLY_WINDOW_MS = 14 * DAY;     // replies count for recipients sent to in the last 14 days
const RETENTION_MS = 7 * DAY;         // personal data of a finished campaign is kept 7 days
const CATCHUP_WINDOW_MS = 48 * 3600 * 1000;
const CLOCK_SLACK_MS = 60000;         // WhatsApp timestamps vs our clock

// proto.WebMessageInfo.Status
const DELIVERY_ACK = 3;
const READ = 4;

const fold = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/ı/g, 'i')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// Single words only count as the whole message ("dur" alone, not "dur bir dakika");
// phrases count anywhere as whole words ("tolong jangan kirim lagi ya").
const STOP_WORDS = new Set(['stop', 'berhenti', 'unsubscribe', 'dur', 'durdur', 'gönderme', 'istemiyorum', 'stop please', 'tolong stop'].map(fold));
const STOP_PHRASES = ['jangan kirim lagi', 'jangan kirim pesan lagi', 'berhenti kirim', 'stop kirim', 'mesaj gönderme', 'artık gönderme', 'bana mesaj atma'].map(fold);

function isOptOut(text) {
    const t = fold(text);
    if (!t) return false;
    if (STOP_WORDS.has(t)) return true;
    const padded = ` ${t} `;
    return STOP_PHRASES.some(p => padded.includes(` ${p} `));
}

const jidPhone = jid => {
    const d = String(jid || '').split('@')[0].split(':')[0];
    return /^\d{8,15}$/.test(d) ? d : null;
};

/**
 * Phone number (digits) of the person who sent a 1:1 message, or null for groups, status,
 * newsletters and LIDs we cannot map. Baileys 7 may address a chat by LID ("…@lid"); the
 * phone number then comes from key.remoteJidAlt (senderPn on older builds) or, failing that,
 * from the socket's LID mapping store (lidToPn).
 */
async function senderPhone(key, lidToPn) {
    const jid = key?.remoteJid || '';
    if (jid.endsWith('@s.whatsapp.net')) return jidPhone(jid);
    if (!jid.endsWith('@lid')) return null;
    const alt = [key.remoteJidAlt, key.senderPn].find(j => typeof j === 'string' && j.endsWith('@s.whatsapp.net'));
    if (alt) return jidPhone(alt);
    try { return lidToPn ? jidPhone(await lidToPn(jid)) : null; } catch (_) { return null; }
}

const unwrap = m => m?.ephemeralMessage?.message || m?.viewOnceMessage?.message || m?.viewOnceMessageV2?.message
    || m?.documentWithCaptionMessage?.message || m;
const REPLY_KINDS = ['conversation', 'extendedTextMessage', 'imageMessage', 'videoMessage', 'audioMessage',
    'documentMessage', 'stickerMessage', 'contactMessage', 'locationMessage'];

/** { text } for a message a person wrote, or null for reactions, receipts and protocol noise. */
function replyContent(message) {
    const m = unwrap(message);
    if (!m || !REPLY_KINDS.some(k => m[k])) return null;
    const text = m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption
        || m.videoMessage?.caption || m.documentMessage?.caption || '';
    return { text: String(text).slice(0, 500) };
}

const toMs = ts => (ts ? Number(ts) * 1000 : 0); // seconds, number or Long

function recount(c) {
    if (c.purged) return c;
    const n = f => c.items.filter(f).length;
    Object.assign(c, {
        total: c.items.length,
        sent: n(i => i.status === 'sent'),
        failed: n(i => i.status === 'failed'),
        skipped: n(i => i.status === 'skipped'),
        delivered: n(i => i.deliveredAt),
        read: n(i => i.readAt),
        replied: n(i => i.repliedAt),
        optedOut: n(i => i.optOut)
    });
    return c;
}

/** Lookups over all kept campaigns: sent message id -> item, phone -> items (newest send first). */
function buildIndex(campaigns) {
    const byMsg = new Map();
    const byPhone = new Map();
    for (const c of campaigns) {
        if (c.purged) continue;
        for (const item of c.items) {
            for (const id of item.msgIds || []) byMsg.set(id, item);
            if (!item.sentAt) continue;
            const list = byPhone.get(item.phone) || [];
            list.push({ c, item });
            byPhone.set(item.phone, list);
        }
    }
    for (const list of byPhone.values()) list.sort((a, b) => b.item.sentAt - a.item.sentAt);
    return { byMsg, byPhone };
}

/** Applies a delivery/read status to the item that sent msgId. true when something changed. */
function applyReceipt(index, msgId, { delivered, read, at }) {
    const item = index.byMsg.get(msgId);
    if (!item) return false;
    let changed = false;
    if ((delivered || read) && !item.deliveredAt) { item.deliveredAt = at; changed = true; }
    if (read && !item.readAt) { item.readAt = at; changed = true; }
    return changed;
}

/** Records a reply from phone at time at on the most recent matching item. true when recorded. */
function applyReply(index, phone, text, at, now = Date.now()) {
    const hit = (index.byPhone.get(phone) || [])
        .find(({ item }) => item.sentAt <= at + CLOCK_SLACK_MS && now - item.sentAt < REPLY_WINDOW_MS);
    if (!hit) return false;
    const { item } = hit;
    if (isOptOut(text)) item.optOut = true; // sticky, even from an older message arriving late
    if (item.reply && item.reply.at > at) return true; // keep the latest
    item.reply = { text, at };
    item.repliedAt = at;
    // An answer means it arrived and was seen, even with read receipts turned off
    item.deliveredAt = item.deliveredAt || at;
    item.readAt = item.readAt || at;
    return true;
}

function listReplies(campaigns, since = 0) {
    const out = [];
    for (const c of campaigns) {
        if (c.purged) continue;
        for (const i of c.items) {
            if (i.reply && i.reply.at > since) {
                out.push({ ref: i.ref || null, phone: i.phone, name: i.name, campaignId: c.id, text: i.reply.text, at: i.reply.at, optOut: !!i.optOut });
            }
        }
    }
    return out.sort((a, b) => b.at - a.at);
}

/** Deletes names, phones, texts and replies of campaigns finished over 7 days ago; counts stay. */
function purgeExpired(campaigns, now = Date.now()) {
    let changed = false;
    for (const c of campaigns) {
        if (c.purged || !c.finishedAt || now - c.finishedAt < RETENTION_MS) continue;
        recount(c);
        Object.assign(c, { items: [], spec: null, current: null, purged: true });
        changed = true;
    }
    return changed;
}

/**
 * Accounts that need a short catch-up connection now: tracking is on, nothing is sending
 * (an open socket already receives everything), and the account sent in the last 48 h.
 */
function catchUpAccounts(campaigns, trackReplies, now = Date.now()) {
    if (!trackReplies || campaigns.some(c => c.state === 'running' || c.state === 'cooling')) return [];
    const out = new Set();
    for (const c of campaigns) {
        if (c.purged) continue;
        for (const i of c.items) if (i.sentAt && now - i.sentAt < CATCHUP_WINDOW_MS) out.add(i.account);
    }
    return [...out];
}

module.exports = {
    isOptOut, senderPhone, replyContent, toMs, recount, buildIndex, applyReceipt, applyReply,
    listReplies, purgeExpired, catchUpAccounts, DELIVERY_ACK, READ
};
