// "Pesan personal per kontak": which template a contact gets and when its message needs a look.
// No DOM here, so test/personal.test.js can import it.
export const RELS = ['OLD_FRIEND', 'NETWORK', 'PROSPECT'];
export const TABS = ['GENERAL', ...RELS];
export const EMPTY_MARK = '\u0001'; // stands in for a blank {Konteks} in previews

const hasText = (b) => Array.isArray(b) && b.some((x) => String(x).trim());

/** The tab a contact uses: its relationship's tab when that has text, otherwise 'GENERAL' (Umum). */
export function tabFor(draft, relationship) {
  return draft.byRelationship && RELS.includes(relationship) && hasText(draft.templates?.[relationship]) ? relationship : 'GENERAL';
}

export function templateFor(draft, relationship) {
  const tab = tabFor(draft, relationship);
  return tab === 'GENERAL' ? draft.bubbles : draft.templates[tab];
}

/** "Perlu dicek": the message uses {Konteks} but this person has no context yet. */
export const needsCheck = (texts, context) => texts.some((x) => String(x).includes('{Konteks}')) && !String(context || '').trim();
