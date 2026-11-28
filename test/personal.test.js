'use strict';
// "Pesan personal per kontak": {Konteks}, template per relationship, needs-check, CSV columns, locked campaign.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const M = require('../lib/message');
const { importCsv, exportCsv, parseRelationship } = require('../lib/contacts');

test('{Konteks} renders the contact context, empty when blank', () => {
    const vars = { nickname: 'Budi', company: '', custom1: '' };
    assert.equal(M.renderText('Halo {Nickname}, {Konteks}!', { ...vars, context: 'teman SMA' }), 'Halo Budi, teman SMA!');
    assert.equal(M.renderText('Halo {Nickname}, {Konteks}!', vars), 'Halo Budi, !');
});

test('AI output must keep {Konteks}', () => {
    assert.deepEqual(M.validateAiBubbles('Hai {Nickname}, {Konteks}', ['Halo {Nickname}, {Konteks}'], 3), ['Halo {Nickname}, {Konteks}']);
    assert.equal(M.validateAiBubbles('Hai {Nickname}, {Konteks}', ['Halo {Nickname}'], 3), null);
});

test('template per relationship falls back to Umum', async () => {
    const { templateFor, tabFor } = await import('../web/js/personal.js');
    const draft = { bubbles: ['umum'], byRelationship: true, templates: { OLD_FRIEND: ['lama'], NETWORK: ['  '], PROSPECT: ['beli'] } };
    assert.deepEqual(templateFor(draft, 'OLD_FRIEND'), ['lama']);
    assert.deepEqual(templateFor(draft, 'PROSPECT'), ['beli']);
    assert.deepEqual(templateFor(draft, 'NETWORK'), ['umum']); // empty tab
    assert.deepEqual(templateFor(draft, ''), ['umum']);        // no relationship
    assert.equal(tabFor({ ...draft, byRelationship: false }, 'OLD_FRIEND'), 'GENERAL'); // switch off
});

test('needs check when the message uses {Konteks} and context is blank', async () => {
    const { needsCheck } = await import('../web/js/personal.js');
    assert.equal(needsCheck(['Halo', 'ingat {Konteks}?'], ''), true);
    assert.equal(needsCheck(['ingat {Konteks}?'], '   '), true);
    assert.equal(needsCheck(['ingat {Konteks}?'], 'reuni'), false);
    assert.equal(needsCheck(['Halo {Nickname}'], ''), false);
});

test('CSV round trip keeps Konteks and Hubungan', () => {
    const src = [];
    importCsv(src, 'name,phone,Konteks,Hubungan\nBudi,08123456789,"teman SMA, reuni 2023",Kenalan lama\nAyşe,0532 123 45 67,,Potansiyel Müşteri\nCici,08129999999,,prospect\n');
    assert.equal(src[0].context, 'teman SMA, reuni 2023');
    assert.deepEqual(src.map(c => c.relationship), ['OLD_FRIEND', 'PROSPECT', 'PROSPECT']);
    const csv = exportCsv(src);
    assert.match(csv.split(/\r?\n/)[0], /Konteks,Hubungan$/);
    const back = [];
    importCsv(back, csv);
    assert.deepEqual(back.map(c => [c.context, c.relationship]), src.map(c => [c.context, c.relationship]));
    // merge fills blanks only
    importCsv(back, 'name,phone,Konteks,Hubungan\nBudi,08123456789,lain,Relasi\nAyşe,0532 123 45 67,kantor,\n');
    assert.deepEqual([back[0].context, back[0].relationship], ['teman SMA, reuni 2023', 'OLD_FRIEND']);
    assert.equal(back[1].context, 'kantor');
});

test('parseRelationship accepts codes, ID and TR labels', () => {
    assert.equal(parseRelationship('NETWORK'), 'NETWORK');
    assert.equal(parseRelationship('relasi'), 'NETWORK');
    assert.equal(parseRelationship('RELASI'), 'NETWORK');
    assert.equal(parseRelationship('Çevre'), 'NETWORK');
    assert.equal(parseRelationship('Eski Tanıdık'), 'OLD_FRIEND');
    assert.equal(parseRelationship(''), '');
    assert.equal(parseRelationship('musuh'), null);
});

test('sanitizeRecipients validates the locked list', () => {
    const known = new Set(['a', 'b']);
    assert.equal(M.sanitizeRecipients('x', known), null);
    assert.equal(M.sanitizeRecipients([], known), null);
    assert.equal(M.sanitizeRecipients([{ contactId: 'a', bubbles: 'hi' }], known), null);
    assert.equal(M.sanitizeRecipients([{ contactId: 'a', bubbles: ['1', '2', '3', '4', '5', '6'] }], known), null);
    assert.equal(M.sanitizeRecipients([{ contactId: 'a', bubbles: ['x'.repeat(4097)] }], known), null);
    const ok = M.sanitizeRecipients([{ contactId: 'b', bubbles: ['B'] }, { contactId: 'zz', bubbles: ['?'] }, { contactId: 'b', bubbles: ['again'] }, { contactId: 'a', bubbles: ['A'] }], known);
    assert.deepEqual([...ok.entries()], [['b', ['B']], ['a', ['A']]]);
});

test('server sends exactly the reviewed per-person text', async () => {
    const express = require('express');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kr-personal-'));
    Object.assign(process.env, { APP_PASSWORD: 'pw', DATA_DIR: dir });
    const sent = [];
    const gw = {
        nodeStatus: () => ({ registered: true }),
        ensureConnected: async () => null,
        markUnavailable: async () => {},
        sendMessage: async (account, phone, text) => { sent.push([phone, text]); return { ok: true }; },
        logger: { warn() {}, error() {}, info() {} },
        SESSIONS_DIR: dir
    };
    const app = express();
    require('../webapp').mount(app, gw);
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/app/api`;
    let cookie = '';
    const call = async (method, p, body) => {
        const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', cookie }, body: body && JSON.stringify(body) });
        if (r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
        return { status: r.status, data: await r.json() };
    };
    try {
        await call('POST', '/login', { password: 'pw' });
        const a = (await call('POST', '/contacts', { name: 'Ani', phone: '08111111111' })).data;
        const b = (await call('POST', '/contacts', { name: 'Budi', phone: '08222222222' })).data;
        assert.equal(a.relationship, '');
        assert.equal((await call('PATCH', `/contacts/${a.id}`, { relationship: 'Relasi', context: 'teman kantor' })).data.relationship, 'NETWORK');
        assert.equal((await call('PATCH', `/contacts/${a.id}`, { relationship: 'bos' })).data.code, 'BAD_RELATIONSHIP');
        await call('PUT', '/settings', { antiBan: { typingSim: false } });

        const draft = { bubbles: [''], attachments: [], account: 'personal', byRelationship: true, templates: { NETWORK: ['Halo {Nickname}'] } };
        assert.equal((await call('POST', '/campaign', { ...draft, recipients: [{ contactId: a.id, bubbles: [1] }] })).data.code, 'BAD_RECIPIENTS');
        assert.equal((await call('POST', '/campaign', { ...draft, recipients: [{ contactId: 'nobody', bubbles: ['x'] }] })).data.code, 'NO_CONTACTS');
        assert.equal((await call('POST', '/campaign', { ...draft, recipients: [{ contactId: a.id, bubbles: ['  '] }] })).data.code, 'EMPTY_MESSAGE');

        // Braces in the locked text must not be resolved again
        const res = await call('POST', '/campaign', { ...draft, recipients: [
            { contactId: b.id, bubbles: ['Halo Budi {a|b} {Nickname}'] },
            { contactId: a.id, bubbles: ['Halo Ani, teman kantor'] }
        ] });
        assert.equal(res.status, 200);
        for (let i = 0; i < 50 && sent.length === 0; i++) await new Promise(r => setTimeout(r, 20));
        assert.deepEqual(sent[0], ['628222222222', 'Halo Budi {a|b} {Nickname}']);
        const camp = (await call('GET', '/campaign')).data;
        assert.deepEqual(camp.items.map(i => i.contactId), [b.id, a.id]);
        assert.equal(camp.spec, undefined); // the locked text stays server-side
        const kept = (await call('GET', '/draft')).data;
        assert.equal(kept.byRelationship, true);
        assert.deepEqual(kept.templates.NETWORK, ['Halo {Nickname}']);
        await call('POST', '/campaign/stop');
    } finally {
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
