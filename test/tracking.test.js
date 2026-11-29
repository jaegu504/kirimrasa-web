'use strict';
// Sapa banyak: Bearer auth, direct recipients, receipts, replies (incl. @lid), opt-out, retention, catch-up.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const T = require('../lib/tracking');
const M = require('../lib/message');
const C = require('../lib/contacts');

const tick = () => new Promise(r => setTimeout(r, 20));

function startServer({ apiKey = 'gateway-key' } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kr-track-'));
    Object.assign(process.env, { APP_PASSWORD: 'pw', API_KEY: apiKey, DATA_DIR: dir });
    const sent = [];
    const gw = {
        nodeStatus: () => ({ registered: true }),
        ensureConnected: async () => null,
        markUnavailable: async () => {},
        sendMessage: async (account, phone, text) => {
            sent.push([phone, text]);
            return { key: { id: `MSG${sent.length}` } };
        },
        logger: { warn() {}, error() {}, info() {} },
        SESSIONS_DIR: dir
    };
    const app = express();
    const hooks = require('../webapp').mount(app, gw);
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/app/api`;
    const call = async (method, p, body, token = 'pw') => {
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;
        const r = await fetch(base + p, { method, headers, body: body && JSON.stringify(body) });
        return { status: r.status, data: await r.json() };
    };
    const close = () => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); };
    return { call, hooks, sent, close };
}

test('Bearer auth: password and API key accepted, wrong token rejected, then locked out', async () => {
    const s = startServer();
    try {
        assert.equal((await s.call('GET', '/me', null, null)).status, 401);
        assert.equal((await s.call('GET', '/me', null, 'pw')).status, 200);
        assert.equal((await s.call('GET', '/me', null, 'gateway-key')).status, 200);
        const bad = await s.call('GET', '/me', null, 'nope');
        assert.deepEqual([bad.status, bad.data.code], [401, 'BAD_TOKEN']);
        for (let i = 0; i < 4; i++) await s.call('GET', '/me', null, 'nope');
        const locked = await s.call('GET', '/me', null, 'pw'); // even the right token, for the rest of the minute
        assert.deepEqual([locked.status, locked.data.code], [429, 'TOO_MANY_TRIES']);
    } finally {
        s.close();
    }
});

test('sanitizeDirect validates refs, phones, names and bubbles', () => {
    const norm = p => C.normalizePhone(p, '62');
    const ok = { ref: 'a', phone: '0811 1111 111', name: 'Ani', bubbles: ['Hai'] };
    assert.equal(M.sanitizeDirect([], norm).code, 'BAD_RECIPIENTS');
    assert.equal(M.sanitizeDirect(Array(10001).fill(ok), norm).code, 'BAD_RECIPIENTS');
    assert.equal(M.sanitizeDirect([{ ...ok, ref: '' }], norm).code, 'BAD_REF');
    assert.equal(M.sanitizeDirect([{ ...ok, ref: 'x'.repeat(101) }], norm).code, 'BAD_REF');
    assert.deepEqual(M.sanitizeDirect([ok, { ...ok, phone: '0822' }], norm), { code: 'DUPLICATE_REF', ref: 'a' });
    assert.deepEqual(M.sanitizeDirect([{ ...ok, phone: '12' }], norm), { code: 'INVALID_PHONE', ref: 'a' });
    assert.equal(M.sanitizeDirect([{ ...ok, name: 'n'.repeat(201) }], norm).code, 'BAD_RECIPIENTS');
    assert.equal(M.sanitizeDirect([{ ...ok, bubbles: [] }], norm).code, 'BAD_RECIPIENTS');
    assert.equal(M.sanitizeDirect([{ ...ok, bubbles: ['1', '2', '3', '4', '5', '6'] }], norm).code, 'BAD_RECIPIENTS');
    assert.equal(M.sanitizeDirect([{ ...ok, bubbles: ['x'.repeat(4097)] }], norm).code, 'BAD_RECIPIENTS');
    const { list } = M.sanitizeDirect([ok, { ref: 'b', phone: '+62 811-1111-111', bubbles: ['dup'] }, { ref: 'c', phone: '+905321234567', bubbles: ['Merhaba'] }], norm);
    assert.deepEqual(list.map(r => [r.ref, r.phone]), [['a', '628111111111'], ['c', '905321234567']]);
});

test('direct campaign sends the exact text, tracks receipts, replies (@lid) and opt-out', async () => {
    const s = startServer();
    try {
        await s.call('PUT', '/settings', { antiBan: { typingSim: false } });
        assert.equal((await s.call('GET', '/settings')).data.trackReplies, true);
        const bad = await s.call('POST', '/campaign', { recipients: [{ ref: 'r1', phone: 'abc', bubbles: ['x'] }] });
        assert.deepEqual([bad.status, bad.data.code, bad.data.ref], [400, 'INVALID_PHONE', 'r1']);

        const res = await s.call('POST', '/campaign', { account: 'personal', recipients: [
            { ref: 'r1', phone: '08111111111', name: 'Ani', bubbles: ['Halo {Nickname} {a|b}'] },
            { ref: 'r2', phone: '+62 811 1111 111', name: 'Dup', bubbles: ['dropped'] },
            { ref: 'r3', phone: '08222222222', name: 'Budi', bubbles: ['Hai Budi'] }
        ] });
        assert.equal(res.status, 200);
        for (let i = 0; i < 100 && s.sent.length < 1; i++) await tick();
        assert.deepEqual(s.sent, [['628111111111', 'Halo {Nickname} {a|b}']]); // next contact waits 25-60 s
        let camp = (await s.call('GET', '/campaign')).data;
        assert.deepEqual(camp.items.map(i => [i.ref, i.contactId, i.name, i.status]),
            [['r1', null, 'Ani', 'sent'], ['r3', null, 'Budi', 'pending']]);
        assert.equal(camp.items[0].msgIds, undefined); // internal
        assert.equal((await s.call('GET', '/draft')).data.bubbles[0], ''); // the web draft is untouched

        // Receipts: delivered via messages.update, read via message-receipt.update
        s.hooks.onUpdates([{ key: { id: 'MSG1' }, update: { status: 3 } }]);
        s.hooks.onReceipts([{ key: { id: 'MSG1' }, receipt: { readTimestamp: Math.floor(Date.now() / 1000) } }]);
        const item = (await s.call('GET', `/campaign/${camp.id}`)).data.items[0];
        assert.ok(item.deliveredAt && item.readAt);

        // A reply addressed by LID, mapped through the LID store
        const lidToPn = async lid => (lid === '1234567@lid' ? '628111111111:3@s.whatsapp.net' : null);
        const t1 = Math.floor(Date.now() / 1000) + 1;
        await s.hooks.onMessages([
            { key: { remoteJid: '1234567@lid', fromMe: false, id: 'IN1' }, messageTimestamp: t1, message: { conversation: 'Makasih ya!' } },
            { key: { remoteJid: '999@lid', fromMe: false, id: 'IN2' }, messageTimestamp: t1, message: { conversation: 'unknown' } },
            { key: { remoteJid: '628111111111@s.whatsapp.net', fromMe: true, id: 'OUT' }, message: { conversation: 'me' } }
        ], lidToPn);
        let replies = (await s.call('GET', '/replies')).data;
        assert.deepEqual(replies.map(r => [r.ref, r.phone, r.campaignId, r.text, r.optOut]), [['r1', '628111111111', camp.id, 'Makasih ya!', false]]);

        // Opt-out with the phone in remoteJidAlt; since filter returns only the newer reply
        await s.hooks.onMessages([{ key: { remoteJid: '1234567@lid', remoteJidAlt: '628111111111@s.whatsapp.net', id: 'IN3' },
            messageTimestamp: t1 + 5, message: { extendedTextMessage: { text: 'STOP!' } } }]);
        replies = (await s.call('GET', `/replies?since=${t1 * 1000}`)).data;
        assert.deepEqual(replies.map(r => [r.text, r.optOut, r.at]), [['STOP!', true, (t1 + 5) * 1000]]);
        assert.equal((await s.call('GET', `/replies?since=${(t1 + 5) * 1000}`)).data.length, 0);
        camp = (await s.call('GET', '/campaign')).data;
        assert.deepEqual([camp.replied, camp.optedOut, camp.read, camp.delivered], [1, 1, 1, 1]);
        assert.equal(camp.items[0].repliedAt, (t1 + 5) * 1000);

        // Tracking off: replies are ignored
        await s.call('PUT', '/settings', { trackReplies: false });
        await s.hooks.onMessages([{ key: { remoteJid: '628111111111@s.whatsapp.net', id: 'IN4' }, messageTimestamp: t1 + 9, message: { conversation: 'later' } }]);
        assert.equal((await s.call('GET', '/replies')).data[0].text, 'STOP!');
        assert.equal((await s.call('GET', '/campaign/c_nope')).data.code, 'NO_CAMPAIGN');
    } finally {
        await s.call('POST', '/campaign/stop');
        s.close();
    }
});

test('stop phrases: whole message or clear phrase, not inside normal sentences', () => {
    for (const t of ['stop', ' STOP ', 'Stop.', 'berhenti', 'Berhenti!!', 'jangan kirim lagi', 'Tolong jangan kirim lagi ya',
        'unsubscribe', 'Dur', 'durdur', 'GÖNDERME', 'gonderme', 'İSTEMİYORUM', 'istemiyorum', 'Bana mesaj gönderme']) {
        assert.equal(T.isOptOut(t), true, t);
    }
    for (const t of ['', 'Makasih', 'jangan lupa stop di depan ya', 'kapan berhenti hujannya?', 'dur bir dakika',
        'bunu kaybetmek istemiyorum', 'stopwatch', 'unstoppable', 'mau kirim lagi dong']) {
        assert.equal(T.isOptOut(t), false, t);
    }
});

test('senderPhone maps PN, LID via alt field or store, and ignores groups', async () => {
    assert.equal(await T.senderPhone({ remoteJid: '628111111111@s.whatsapp.net' }), '628111111111');
    assert.equal(await T.senderPhone({ remoteJid: '628111111111:12@s.whatsapp.net' }), '628111111111');
    assert.equal(await T.senderPhone({ remoteJid: '55@lid', remoteJidAlt: '905321234567@s.whatsapp.net' }), '905321234567');
    assert.equal(await T.senderPhone({ remoteJid: '55@lid', senderPn: '905321234567@s.whatsapp.net' }), '905321234567');
    assert.equal(await T.senderPhone({ remoteJid: '55@lid' }, async () => '628222222222@s.whatsapp.net'), '628222222222');
    assert.equal(await T.senderPhone({ remoteJid: '55@lid' }, async () => null), null);
    assert.equal(await T.senderPhone({ remoteJid: '55@lid' }, async () => { throw new Error('x'); }), null);
    assert.equal(await T.senderPhone({ remoteJid: '1203630@g.us', participant: '628111111111@s.whatsapp.net' }), null);
    assert.equal(await T.senderPhone({ remoteJid: 'status@broadcast' }), null);
    assert.equal(T.replyContent({ reactionMessage: { text: '👍' } }), null);
    assert.deepEqual(T.replyContent({ ephemeralMessage: { message: { imageMessage: { caption: 'foto' } } } }), { text: 'foto' });
});

test('retention: finished campaigns lose personal data after 7 days, counts stay', () => {
    const DAY = 24 * 3600 * 1000;
    const now = Date.now();
    const item = { id: 'i_0', ref: 'r', name: 'Ani', phone: '628111111111', status: 'sent', sentAt: now - 9 * DAY, readAt: now - 9 * DAY, reply: { text: 'hai', at: now - 9 * DAY }, repliedAt: now - 9 * DAY, msgIds: ['A'] };
    const old = { id: 'c1', state: 'done', finishedAt: now - 8 * DAY, items: [item], spec: { locked: { i_0: ['hai'] } } };
    const fresh = { id: 'c2', state: 'done', finishedAt: now - 6 * DAY, items: [{ ...item }] };
    const running = { id: 'c3', state: 'paused', finishedAt: null, items: [{ ...item }] };
    assert.equal(T.purgeExpired([old, fresh, running], now), true);
    assert.deepEqual([old.items, old.spec, old.purged, old.total, old.sent, old.read, old.replied], [[], null, true, 1, 1, 1, 1]);
    assert.equal(fresh.items.length, 1);
    assert.equal(running.items.length, 1);
    assert.equal(T.purgeExpired([old, fresh, running], now), false);
    assert.deepEqual(T.listReplies([old]), []);
});

test('catch-up: only with tracking on, nothing sending, and a send in the last 48 h', () => {
    const H = 3600 * 1000;
    const now = Date.now();
    const camp = (state, items) => ({ state, items });
    const recent = camp('done', [{ account: 'personal', sentAt: now - 47 * H }, { account: 'business', sentAt: now - 49 * H }]);
    assert.deepEqual(T.catchUpAccounts([recent], true, now), ['personal']);
    assert.deepEqual(T.catchUpAccounts([recent], false, now), []);
    assert.deepEqual(T.catchUpAccounts([camp('running', []), recent], true, now), []);
    assert.deepEqual(T.catchUpAccounts([camp('done', [{ account: 'personal', sentAt: now - 49 * H }])], true, now), []);
    assert.deepEqual(T.catchUpAccounts([camp('stopped', [{ account: 'business', sentAt: null }])], true, now), []);
});
