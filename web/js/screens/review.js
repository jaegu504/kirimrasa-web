// "Tinjau per orang" (Pesan personal per kontak): every recipient's final message before the campaign starts.
// Spintax is resolved once here and locked; the server sends exactly the text shown (POST /campaign `recipients`).
import { api, errText } from '../api.js';
import { h, icon, toggle, largeTitle, iconButton, toast, openDialog, fill } from '../dom.js';
import { t } from '../i18n.js';
import { S, emit, spin, interpolate, smartNickname, initials } from '../store.js';
import { templateFor, needsCheck, EMPTY_MARK } from '../personal.js';
import { refreshCampaign } from '../actions.js';

const PAGE = 100;
let rows = [];
let filter = 'all';
let shown = PAGE;
let el = {};
let sending = false;

const nameOf = (c) => (c.name || '').replace(/\(.*?\)/g, '').trim() || c.phone;
const vars = (row, context) => ({ nickname: row.c.nickname || smartNickname(row.c.name), company: row.c.company, custom1: row.c.custom1, context });
const finalTexts = (row, texts = row.texts, context = row.context) => texts.map((x) => interpolate(x, vars(row, context.trim())));
const check = (row) => needsCheck(row.texts, row.context);

/** Chat bubbles for a preview; a blank {Konteks} shows as an orange "[konteks kosong]". */
function bubbles(row, texts = row.texts, context = row.context) {
  const p = t().personal;
  return texts.map((x) => interpolate(x, vars(row, context.trim() || EMPTY_MARK))).filter((x) => x.trim()).map((x, i) =>
    h('div', { class: 'chat-bubble' + (i === 0 ? ' first' : '') },
      h('p', { class: 'chat-text' }, x.split(EMPTY_MARK).flatMap((part, k) => (k ? [h('span', { class: 'empty-ctx tone-orange' }, p.emptyContext), part] : [part])))));
}

export function openReview(root, { onBack, onSent }) {
  const p = t().personal;
  const sel = S.contacts.filter((c) => c.selected);
  rows = (sel.length ? sel : S.contacts).map((c) => {
    const base = templateFor(S.draft, c.relationship).map(spin);
    return { c, base, texts: [...base], context: c.context || '', edited: false, skipped: false };
  });
  filter = 'all'; shown = PAGE; sending = false;
  el = { onBack, onSent };
  el.summary = h('p', { class: 'strong pad-left-4', role: 'status' });
  el.filters = h('div', { class: 'chips scroll-x', role: 'toolbar', 'aria-label': p.reviewTitle });
  el.list = h('div', { class: 'stack-12' });
  el.send = h('button', { type: 'button', class: 'capsule send press', onclick: send }, icon('send', 20, 'plane'), h('span', null));
  root.replaceChildren(
    largeTitle(p.reviewTitle, iconButton('x', p.back, onBack, 'round-card')),
    el.summary,
    el.filters,
    el.list,
    h('div', { class: 'stack-8 send-block' }, h('p', { class: 'caption center' }, p.delaysStay), el.send));
  renderList();
  root.scrollIntoView?.({ block: 'start' });
}

function counts() {
  const skipped = rows.filter((r) => r.skipped).length;
  const needs = rows.filter((r) => !r.skipped && check(r)).length;
  return { all: rows.length, check: needs, skipped, ready: rows.length - skipped - needs };
}

function updateTop() {
  const p = t().personal;
  const n = counts();
  el.summary.textContent = p.summary(n.ready, n.check);
  fill(el.filters, ['all', 'check', 'skipped'].map((k) => h('button', {
    type: 'button', class: 'chip press', 'aria-pressed': String(filter === k),
    onclick: () => { filter = k; shown = PAGE; renderList(); },
  }, `${p.filters[k]} (${n[k]})`)));
  const toSend = n.all - n.skipped;
  el.send.lastChild.textContent = sending ? t().compose.sending : p.sendN(toSend);
  el.send.disabled = sending || toSend === 0;
}

function renderList() {
  const p = t().personal;
  const list = rows.filter((r) => (filter === 'check' ? !r.skipped && check(r) : filter === 'skipped' ? r.skipped : true));
  fill(el.list,
    list.length ? null : h('div', { class: 'card pad-20 center muted' }, p.nobody),
    list.slice(0, shown).map(card),
    list.length > shown ? h('button', { type: 'button', class: 'text-btn press', onclick: () => { shown += PAGE; renderList(); } }, p.showMore) : null);
  updateTop();
}

function card(row) {
  const p = t().personal;
  const name = nameOf(row.c);
  return h('div', { class: 'card pad-16 stack-10' + (row.skipped ? ' muted' : '') },
    h('div', { class: 'row-line' },
      h('span', { class: 'avatar', style: { background: 'var(--g-orange)' } }, initials(name)),
      h('span', { class: 'row-text' }, h('strong', { class: 'ellipsis' }, name), h('span', { class: 'caption' }, '+' + row.c.phone)),
      row.c.relationship ? h('span', { class: 'pill tone-purple' }, p.rel[row.c.relationship]) : null,
      row.edited ? h('span', { class: 'pill tone-blue' }, p.edited) : null),
    h('div', { class: 'chat-body compact' }, bubbles(row)),
    h('div', { class: 'row-line' },
      h('span', { class: 'row-text' }, p.skipThis),
      toggle(row.skipped, (v) => { row.skipped = v; updateTop(); }, `${p.skipThis}: ${name}`)),
    h('button', { type: 'button', class: 'text-btn press', onclick: () => editRow(row) }, icon('pencil', 16), ' ', p.edit));
}

/** Edit one person: context (optionally saved to the contact) and this campaign's text, with live preview. */
function editRow(row) {
  const p = t().personal;
  const name = nameOf(row.c);
  const ctx = h('textarea', { class: 'field', rows: 2, placeholder: p.contextHint, 'aria-label': p.contextLabel });
  ctx.value = row.context;
  const keep = h('input', { type: 'checkbox' });
  const areas = row.texts.map((x, i) => {
    const ta = h('textarea', { class: 'field bubble-input', rows: 3, 'aria-label': t().compose.bubble(i + 1) });
    ta.value = x;
    return ta;
  });
  const preview = h('div', { class: 'chat-body compact' });
  const draw = () => fill(preview, bubbles(row, areas.map((a) => a.value), ctx.value));
  [ctx, ...areas].forEach((a) => a.addEventListener('input', draw));
  draw();
  openDialog({
    title: p.editTitle(name),
    body: h('div', { class: 'stack-10' },
      h('label', { class: 'stack-6' }, h('span', { class: 'caption strong' }, p.contextLabel), ctx),
      h('label', { class: 'row-line' }, keep, h('span', null, p.saveToContact)),
      h('span', { class: 'caption strong' }, p.messageThisOnly),
      areas,
      h('button', { type: 'button', class: 'pill tone-blue press', onclick: () => { areas.forEach((a, i) => { a.value = row.base[i] ?? ''; }); draw(); } }, p.resetTemplate),
      h('span', { class: 'caption strong' }, p.preview),
      preview),
    actions: [{ label: t().cancel }, { label: t().save, kind: 'primary', onClick: async () => {
      if (keep.checked) {
        try { Object.assign(row.c, await api('/contacts/' + encodeURIComponent(row.c.id), { method: 'PATCH', body: { context: ctx.value } })); emit('contacts'); }
        catch (e) { toast(errText(e), 'red'); return false; }
      }
      row.texts = areas.map((a) => spin(a.value)); // spintax typed here is locked too
      row.context = ctx.value;
      row.edited = row.texts.join('\n') !== row.base.join('\n') || row.context.trim() !== (row.c.context || '').trim();
      renderList();
    } }],
  });
}

async function send() {
  const p = t().personal;
  if (sending) return;
  const list = rows.filter((r) => !r.skipped);
  if (!list.length) { toast(p.noneToSend, 'orange'); return; }
  sending = true; updateTop();
  try {
    const { bubbles: b, attachments, account, byRelationship, templates } = S.draft;
    await api('/campaign', { method: 'POST', body: {
      bubbles: b, attachments, account, byRelationship, templates,
      recipients: list.map((r) => ({ contactId: r.c.id, bubbles: finalTexts(r) })),
    } });
    toast(t().compose.started, 'green');
    await refreshCampaign();
    el.onSent();
  } catch (e) {
    toast(errText(e), 'red');
    if (e.code === 'CAMPAIGN_RUNNING') emit('go', { tab: 'queue' });
    if (e.code === 'NOT_CONNECTED') emit('go', { tab: 'settings', opts: { link: 'personal' } });
  }
  sending = false;
  if (el.send.isConnected) updateTop();
}
