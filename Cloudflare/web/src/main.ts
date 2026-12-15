import { Alias, api, ApiError, Destination, Me } from './api';

type Child = Node | string | null | undefined | false;

// Builds DOM nodes with textContent only, so alias notes and server messages are never parsed as HTML.
function h(tag: string, attrs: Record<string, string | ((e: Event) => void)> = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === 'function') el.addEventListener(k.replace(/^on/, ''), v);
    else el.setAttribute(k, v);
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

// Static, trusted SVG markup only (never user data), so innerHTML is safe here.
const ICONS = {
  refresh: '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  more: '<circle cx="5" cy="12" r="1.25" fill="currentColor"/><circle cx="12" cy="12" r="1.25" fill="currentColor"/><circle cx="19" cy="12" r="1.25" fill="currentColor"/>',
};
function iconButton(icon: keyof typeof ICONS, label: string, onclick: () => void, extraClass = ''): HTMLButtonElement {
  const b = h('button', { type: 'button', class: `icon ${extraClass}`.trim(), title: label, 'aria-label': label, onclick }) as HTMLButtonElement;
  b.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[icon]}</svg>`;
  return b;
}

const app = document.getElementById('app')!;
const accountBox = document.getElementById('account')!;

let me: Me;
let aliases: Alias[] = [];
let message: { kind: 'error' | 'info'; text: string } | undefined;
let showRemoved = false;

/** The alias being edited. */
interface Edit {
  address: string;
  note: string;
  tag: string;
  expiresOn: string; // yyyy-mm-dd in the user's time zone; '' = never
  saving: boolean;
}
let editing: Edit | undefined;
/** Address whose action menu is open. */
let menuFor: string | undefined;

/** Form state lives outside the DOM so re-renders never lose what the user typed or was offered. */
interface Draft {
  domain: string;
  suggestion?: string; // free random local part offered by the API
  suggesting: boolean;
  custom: boolean;
  customName: string;
  note: string;
  tag: string;
  expiresOn: string; // yyyy-mm-dd in the user's time zone; '' = never
  busy: boolean;
  copied: boolean; // brief "Copied" feedback on the copy button
}
let draft: Draft | undefined;
let suggestSeq = 0;

/** Destination setup: shown when there is none, it isn't verified yet, or the user is changing it. */
interface DestinationForm { changing: boolean; other: string; busy: boolean; checking: boolean }
const destForm: DestinationForm = { changing: false, other: '', busy: false, checking: false };

// Page regions, so one part can re-render without disturbing the others.
const bannerEl = h('div');
const destinationEl = h('div');
const formEl = h('div');
const listEl = h('div');

const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return d; };
const shortDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

/** End of the chosen day in the user's own time zone, with an explicit offset. */
function endOfDayIso(yyyyMmDd: string): string {
  const [y, m, d] = yyyyMmDd.split('-').map(Number);
  const off = -new Date(y, m - 1, d, 23, 59, 59).getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `${yyyyMmDd}T23:59:59${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

const errorText = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);

function setMessage(kind: 'error' | 'info', text: string) {
  message = { kind, text };
  renderBanner();
}

const verified = () => !!me.destination?.verified;

async function newSuggestion() {
  if (!draft) return;
  const seq = ++suggestSeq;
  draft.suggestion = undefined;
  draft.suggesting = true;
  renderForm();
  try {
    const s = await api.suggest(draft.domain);
    if (seq === suggestSeq) draft.suggestion = s.localPart;
  } catch (err) {
    if (seq === suggestSeq) setMessage('error', errorText(err, 'Could not get a suggestion.'));
  } finally {
    if (seq === suggestSeq) { draft.suggesting = false; renderForm(); }
  }
}

async function boot() {
  try {
    me = await api.me();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      // Usually the Access session has expired, and reloading sends the browser through sign-in again.
      // If it keeps coming back, the message says why the Worker refused the token (e.g. a wrong ACCESS_AUD).
      app.replaceChildren(h('section', { class: 'card' },
        h('p', {}, 'Your sign-in has expired.'),
        h('p', { class: 'muted' }, err.message),
        h('button', { onclick: () => window.location.reload() }, 'Sign in again')));
      return;
    }
    throw err;
  }
  accountBox.replaceChildren(
    h('span', { class: 'avatar', 'aria-hidden': 'true' }, me.email.charAt(0).toUpperCase() || '?'),
    h('span', { class: 'account-name', title: me.email }, me.email),
    // Cloudflare Access's own sign-out endpoint for this hostname.
    h('a', { class: 'link', href: '/cdn-cgi/access/logout' }, 'Sign out'));
  app.replaceChildren(bannerEl, destinationEl, formEl, listEl);
  await refresh();
  // Pick up verification and new mail counts when the user comes back to the tab.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !editing) void refresh().catch(() => undefined);
  });
}

async function refresh() {
  [me, aliases] = await Promise.all([api.me(), api.list()]);
  const firstDraft = !draft;
  draft ??= {
    domain: me.settings.aliasDomains[0], suggesting: false, custom: false, customName: '', note: '', tag: '', busy: false, copied: false,
    // With a maximum lifetime configured there is no "never": default to the latest allowed date.
    expiresOn: me.settings.maxAliasLifetimeDays > 0 ? localDate(addDays(me.settings.maxAliasLifetimeDays - 1)) : '',
  };
  renderBanner();
  renderDestination();
  renderForm();
  renderList();
  if (firstDraft && me.settings.creationEnabled && verified()) void newSuggestion();
}

function renderBanner() {
  bannerEl.replaceChildren(...(message ? [h('p', { class: `banner ${message.kind}`, role: 'status' }, message.text)] : []));
}

// ------------------------------------------------------------------ destination

async function chooseDestination(email?: string) {
  destForm.busy = true;
  renderDestination();
  try {
    const d = await api.setDestination(email);
    destForm.changing = false;
    destForm.other = '';
    setMessage('info', d.verified
      ? `Alias mail will be forwarded to ${d.email}.`
      : `Cloudflare has sent a verification email to ${d.email}. Click the link in it, then come back here.`);
    const wasVerified = verified();
    await refresh();
    if (!wasVerified && verified()) void newSuggestion();
  } catch (err) {
    setMessage('error', errorText(err, 'Could not set up that address.'));
  } finally {
    destForm.busy = false;
    renderDestination();
  }
}

async function checkVerification() {
  destForm.checking = true;
  renderDestination();
  try {
    const wasVerified = verified();
    await refresh();
    if (verified()) {
      setMessage('info', `${me.destination!.email} is verified. You can create aliases now.`);
      if (!wasVerified) void newSuggestion();
    } else {
      setMessage('info', `${me.destination?.email} isn't verified yet. Check your spam folder if the email hasn't arrived.`);
    }
  } catch (err) {
    setMessage('error', errorText(err, 'Could not check the verification.'));
  } finally {
    destForm.checking = false;
    renderDestination();
  }
}

function renderDestination() {
  const d: Destination | undefined = me.destination;
  if (d?.verified && !destForm.changing) {
    destinationEl.replaceChildren(h('section', { class: 'card destination ok' },
      h('p', {}, 'Alias mail is forwarded to ', h('strong', {}, d.email), '.'),
      h('button', { type: 'button', class: 'link', onclick: () => { destForm.changing = true; renderDestination(); } }, 'Change')));
    return;
  }

  if (d && !d.verified && !destForm.changing) {
    const check = h('button', { type: 'button', onclick: () => void checkVerification() }, destForm.checking ? 'Checking…' : "I've clicked the link") as HTMLButtonElement;
    check.disabled = destForm.checking;
    destinationEl.replaceChildren(h('section', { class: 'card destination pending' },
      h('h2', {}, 'Check your inbox'),
      h('p', {}, 'Cloudflare sent a verification email to ', h('strong', {}, d.email),
        '. Click the link in it so your aliases can forward mail there. It may take a minute to arrive.'),
      h('div', { class: 'edit-actions' },
        check,
        h('button', { type: 'button', class: 'link', onclick: () => { destForm.changing = true; renderDestination(); } }, 'Use a different address'))));
    return;
  }

  // Choosing (or changing) the destination.
  const own = h('button', { type: 'button', onclick: () => void chooseDestination() }, destForm.busy ? 'Setting up…' : `Use ${me.email}`) as HTMLButtonElement;
  own.disabled = destForm.busy;
  let otherRow: HTMLElement | null = null;
  const domains = me.settings.allowedDestinationDomains;
  if (domains.length) {
    const other = h('input', {
      type: 'email', name: 'destination', autocomplete: 'email', placeholder: `you@${domains[0]}`,
      oninput: () => { destForm.other = other.value; },
    }) as HTMLInputElement;
    other.value = destForm.other;
    other.disabled = destForm.busy;
    const use = h('button', { type: 'submit', class: 'secondary' }, 'Use this address') as HTMLButtonElement;
    use.disabled = destForm.busy;
    otherRow = h('form', {
      class: 'row', onsubmit: (ev: Event) => {
        ev.preventDefault();
        if (destForm.other.trim()) void chooseDestination(destForm.other.trim());
      },
    },
      h('label', {}, 'Or another address', other, h('span', { class: 'hint' }, `On ${domains.join(', ')}.`)),
      h('div', { class: 'address-actions' }, use));
  }
  destinationEl.replaceChildren(h('section', { class: 'card destination' },
    h('h2', {}, d ? 'Change where alias mail goes' : 'Where should alias mail go?'),
    h('p', {}, 'Mail sent to your aliases is forwarded to this inbox. Cloudflare will email it a verification link first.'),
    h('div', { class: 'edit-actions' },
      own,
      d ? h('button', { type: 'button', class: 'link', onclick: () => { destForm.changing = false; renderDestination(); } }, 'Cancel') : null),
    otherRow));
}

// ------------------------------------------------------------------ list

/** Element to focus after the next list render (the list is rebuilt on every change). */
let focusAfterRender: string | undefined;

function renderList() {
  const active = document.activeElement as HTMLElement | null;
  const keep = !focusAfterRender && active && listEl.contains(active) ? active.dataset.focus : undefined;
  const removed = aliases.filter((a) => a.status === 'Removed').length;
  const shown = showRemoved ? aliases : aliases.filter((a) => a.status !== 'Removed');
  const s = me.settings;
  listEl.replaceChildren(h('section', { class: 'card' },
    h('div', { class: 'list-head' },
      h('h2', {}, 'Your aliases'),
      removed ? h('button', {
        type: 'button', class: 'link', 'aria-pressed': String(showRemoved),
        onclick: () => { showRemoved = !showRemoved; renderList(); },
      }, showRemoved ? 'Hide removed' : `Show removed (${removed})`) : null),
    h('p', { class: 'muted' }, `${me.quotas.active} of ${s.maxActiveAliasesPerUser} active · ${me.quotas.today} of ${s.maxCreationsPerUserPerDay} created today`),
    shown.length ? h('ul', { class: 'aliases' }, ...shown.map(renderAlias))
      : h('p', { class: 'muted' }, aliases.length ? 'No active aliases.' : 'No aliases yet.')));
  const target = focusAfterRender ?? (keep ? `[data-focus="${CSS.escape(keep)}"]` : undefined);
  focusAfterRender = undefined;
  if (target) listEl.querySelector<HTMLElement>(target)?.focus();
}

/** What has arrived at the alias, so a leak shows up as mail from an unexpected domain. */
function renderActivity(a: Alias): HTMLElement | null {
  const parts: string[] = [];
  if (a.receivedCount > 0) {
    parts.push(`${a.receivedCount} ${a.receivedCount === 1 ? 'message' : 'messages'} forwarded`);
    if (a.lastReceivedAt) parts.push(`last ${shortDate(a.lastReceivedAt)}${a.lastSenderDomain ? ` from ${a.lastSenderDomain}` : ''}`);
  } else if (a.status === 'Active') {
    parts.push('No mail yet');
  }
  if (a.rejectedCount > 0) parts.push(`${a.rejectedCount} refused since it stopped working`);
  return parts.length ? h('div', { class: 'muted activity' }, parts.join(' · ')) : null;
}

function renderAlias(a: Alias): HTMLElement {
  const isEditing = editing?.address === a.address;
  let when: string | null = null;
  if (a.status === 'Removed' && a.removedAt) when = `${a.removedReason === 'expiry' ? 'Expired' : 'Removed'} ${shortDate(a.removedAt)}`;
  else if (a.status === 'Expired' && a.expiresAt) when = `Expired ${shortDate(a.expiresAt)}; mail to it is refused`;
  else if (a.expiresAt) when = `Expires ${shortDate(a.expiresAt)}`;
  return h('li', { class: `alias ${a.status.toLowerCase()}${isEditing ? ' editing' : ''}` },
    h('div', { class: 'alias-body' },
      h('code', {}, a.address),
      h('span', { class: 'badge' }, a.status),
      a.tag && !isEditing ? h('span', { class: 'tag', title: 'Sent as X-Anonymail-Tag' }, a.tag) : null,
      isEditing ? renderEditor(editing!, a) : null,
      !isEditing && a.note ? h('div', { class: 'muted' }, a.note) : null,
      !isEditing && when ? h('div', { class: 'muted' }, when) : null,
      isEditing ? null : renderActivity(a)),
    isEditing ? null : renderMenu(a));
}

// ------------------------------------------------------------------ action menu

const canRemove = (a: Alias) => a.status !== 'Removed';
const canEdit = (a: Alias) => a.status !== 'Removed';

function openMenu(address: string | undefined, focus: 'first' | 'last' | 'trigger' = 'first') {
  const closing = menuFor;
  menuFor = address;
  if (address) focusAfterRender = `.menu[data-for="${CSS.escape(address)}"] [role="menuitem"]:${focus === 'last' ? 'last-of-type' : 'first-of-type'}`;
  else if (closing && focus === 'trigger') focusAfterRender = `.menu-trigger[data-for="${CSS.escape(closing)}"]`;
  renderList();
}

// Any click outside an open menu closes it.
document.addEventListener('click', (ev) => {
  if (menuFor && !(ev.target as HTMLElement).closest('.menu-wrap')) openMenu(undefined);
});

function onMenuKey(ev: KeyboardEvent) {
  const items = [...(ev.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="menuitem"]')];
  const i = items.indexOf(document.activeElement as HTMLElement);
  const move = (n: number) => { ev.preventDefault(); items[(i + n + items.length) % items.length]?.focus(); };
  if (ev.key === 'ArrowDown') move(1);
  else if (ev.key === 'ArrowUp') move(-1);
  else if (ev.key === 'Home') { ev.preventDefault(); items[0]?.focus(); }
  else if (ev.key === 'End') { ev.preventDefault(); items[items.length - 1]?.focus(); }
  else if (ev.key === 'Escape' || ev.key === 'Tab') { if (ev.key === 'Escape') ev.preventDefault(); openMenu(undefined, 'trigger'); }
}

function renderMenu(a: Alias): HTMLElement | null {
  const copyable = a.status === 'Active';
  const editable = canEdit(a) && !editing;
  const removable = canRemove(a);
  if (!copyable && !editable && !removable) return null;
  const open = menuFor === a.address;
  const item = (label: string, onclick: () => void, cls = '') =>
    h('button', {
      type: 'button', role: 'menuitem', tabindex: '-1', class: `menu-item ${cls}`.trim(), 'data-focus': `menu:${a.address}:${label}`,
      onclick: () => { menuFor = undefined; onclick(); },
    }, label);

  const trigger = iconButton('more', `Actions for ${a.address}`, () => openMenu(open ? undefined : a.address), 'menu-trigger');
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', String(open));
  trigger.dataset.for = a.address;
  trigger.dataset.focus = `menu:${a.address}`;
  trigger.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') { ev.preventDefault(); openMenu(a.address, ev.key === 'ArrowUp' ? 'last' : 'first'); }
  });

  const top = [
    copyable ? item('Copy email address', () => copyAddress(a.address)) : null,
    editable ? item('Edit', () => startEdit(a)) : null,
  ].filter(Boolean) as HTMLElement[];
  const menu = open ? h('div', { class: 'menu', role: 'menu', 'aria-label': `Actions for ${a.address}`, onkeydown: (ev: Event) => onMenuKey(ev as KeyboardEvent) },
    ...top,
    top.length && removable ? h('div', { class: 'menu-divider', role: 'separator' }) : null,
    removable ? item('Remove alias', () => void removeAlias(a), 'danger') : null) : null;
  if (menu) menu.dataset.for = a.address;
  return h('div', { class: 'menu-wrap' }, trigger, menu);
}

function copyAddress(address: string) {
  navigator.clipboard.writeText(address).then(
    () => setMessage('info', `Copied ${address} to the clipboard.`),
    () => setMessage('error', 'Could not copy to the clipboard.'));
  focusAfterRender = `.menu-trigger[data-for="${CSS.escape(address)}"]`;
  renderList();
}

async function removeAlias(a: Alias) {
  renderList();
  if (!confirm(`Remove ${a.address}? Mail sent to it will bounce, and the address can't be used again.`)) return;
  try {
    await api.remove(a.address);
    setMessage('info', `${a.address} has been removed. Mail sent to it is now refused.`);
    await refresh();
  } catch (err) {
    setMessage('error', errorText(err, 'Something went wrong.'));
  }
}

// ------------------------------------------------------------------ editing

function startEdit(a: Alias) {
  editing = {
    address: a.address,
    note: a.note ?? '',
    tag: a.tag ?? '',
    expiresOn: a.expiresAt ? localDate(new Date(a.expiresAt)) : '',
    saving: false,
  };
  focusAfterRender = '[data-focus="edit-note"]';
  renderList();
}

function endEdit() {
  const address = editing?.address;
  editing = undefined;
  if (address) focusAfterRender = `.menu-trigger[data-for="${CSS.escape(address)}"]`;
  renderList();
}

/** Builds the PATCH body from what actually changed, so untouched fields are never re-validated. */
function editChanges(e: Edit, a: Alias): { note?: string; expiresAt?: string | null; tag?: string } {
  const out: { note?: string; expiresAt?: string | null; tag?: string } = {};
  const note = e.note.trim();
  if (note !== (a.note ?? '')) out.note = note;
  if (a.status === 'Active') {
    const tag = e.tag.trim().replace(/\s+/g, ' ');
    if (tag !== (a.tag ?? '')) out.tag = tag;
    const was = a.expiresAt ? localDate(new Date(a.expiresAt)) : '';
    if (e.expiresOn !== was) out.expiresAt = e.expiresOn ? endOfDayIso(e.expiresOn) : null;
  }
  return out;
}

async function saveEdit() {
  const e = editing;
  const a = aliases.find((x) => x.address === e?.address);
  if (!e || !a || e.saving) return;
  const changes = editChanges(e, a);
  if (Object.keys(changes).length === 0) return endEdit();
  e.saving = true;
  renderList();
  try {
    const updated = await api.update(e.address, changes);
    aliases = aliases.map((x) => (x.address === updated.address ? updated : x));
    setMessage('info', `Saved changes to ${a.address}.`);
    endEdit();
  } catch (err) {
    e.saving = false;
    setMessage('error', errorText(err, 'Could not save your changes.'));
    renderList();
  }
}

const TAG_HINT = 'Added to forwarded mail as an X-Anonymail-Tag header, so your mail rules can sort it.';

function tagInput(value: string, onInput: (v: string) => void, focus?: string): HTMLInputElement {
  const input = h('input', {
    name: 'tag', maxlength: '40', autocomplete: 'off', placeholder: 'e.g. Shopping',
    pattern: '[A-Za-z0-9][A-Za-z0-9 _.\\-]*', title: 'Letters, digits, spaces, dots, hyphens or underscores',
    ...(focus ? { 'data-focus': focus } : {}),
    oninput: () => onInput(input.value),
  }) as HTMLInputElement;
  input.value = value;
  return input;
}

function renderEditor(e: Edit, a: Alias): HTMLElement {
  const disabled = e.saving;
  const live = a.status === 'Active';
  const note = h('input', {
    name: 'note', maxlength: '200', placeholder: 'e.g. online shop', 'data-focus': 'edit-note',
    oninput: () => { e.note = note.value; },
  }) as HTMLInputElement;
  note.value = e.note;
  note.disabled = disabled;

  const tag = tagInput(e.tag, (v) => { e.tag = v; }, 'edit-tag');
  tag.disabled = disabled || !live;

  // Expiry: the lifetime cap counts from when the alias was created, not from today.
  const maxDays = me.settings.maxAliasLifetimeDays;
  const capped = maxDays > 0;
  const created = new Date(a.createdAt);
  const tomorrow = localDate(addDays(1));
  const latest = localDate(new Date(created.getTime() + (maxDays - 1) * 86_400_000));
  const current = a.expiresAt ? localDate(new Date(a.expiresAt)) : '';
  const expires = h('input', {
    type: 'date', name: 'expiresOn', 'data-focus': 'edit-expires',
    min: current && current < tomorrow ? current : tomorrow,
    ...(capped ? { max: current > latest ? current : latest, required: 'required' } : {}),
    oninput: () => { e.expiresOn = expires.value; },
  }) as HTMLInputElement;
  expires.value = e.expiresOn;
  expires.disabled = disabled || !live;

  const save = h('button', { type: 'submit' }, e.saving ? 'Saving…' : 'Save changes') as HTMLButtonElement;
  save.disabled = disabled;
  return h('form', {
    class: 'edit-panel', 'aria-label': `Edit ${a.address}`,
    onsubmit: (ev: Event) => { ev.preventDefault(); void saveEdit(); },
    onkeydown: (ev: Event) => { if ((ev as KeyboardEvent).key === 'Escape' && !e.saving) { ev.preventDefault(); endEdit(); } },
  },
    h('div', { class: 'row' },
      h('label', {}, 'Note', note),
      h('label', {}, 'Tag', tag, h('span', { class: 'hint' }, live ? TAG_HINT : 'The tag can no longer be changed.'))),
    h('div', { class: 'row' },
      h('label', {}, capped ? 'Expires on' : 'Expires on (leave blank for never)', expires,
        h('span', { class: 'hint' }, live
          ? `Stops working after the end of this day${capped ? `; at most ${maxDays} days after it was created` : ''}.`
          : 'The expiry can no longer be changed.'))),
    h('div', { class: 'edit-actions' },
      save,
      h('button', { type: 'button', class: 'link', onclick: () => endEdit() }, 'Cancel')));
}

// ------------------------------------------------------------------ new alias form

function renderForm() {
  if (!draft || !verified()) {
    // The destination card explains what to do first.
    formEl.replaceChildren();
    return;
  }
  if (!me.settings.creationEnabled) {
    formEl.replaceChildren(h('section', { class: 'card' }, h('p', {}, 'Creating new aliases is paused. Your existing aliases keep receiving mail, and you can still remove them.')));
    return;
  }
  const d = draft;

  const domain = h('select', { name: 'domain', onchange: () => { d.domain = domain.value; if (!d.custom) void newSuggestion(); } },
    ...me.settings.aliasDomains.map((x) => h('option', { value: x }, x))) as HTMLSelectElement;
  domain.value = d.domain;

  // Address: a free random suggestion by default, which can be regenerated at will.
  const regenerate = iconButton('refresh', 'New suggestion', () => void newSuggestion(), d.suggesting ? 'spin' : '');
  regenerate.disabled = d.suggesting || d.busy;
  const full = d.suggestion ? `${d.suggestion}@${d.domain}` : '';
  const copy = iconButton(d.copied ? 'check' : 'copy', d.copied ? 'Copied' : 'Copy address', () => {
    navigator.clipboard.writeText(full).then(() => {
      d.copied = true;
      renderForm();
      setTimeout(() => { d.copied = false; renderForm(); }, 1500);
    }, () => setMessage('error', 'Could not copy to the clipboard.'));
  });
  copy.disabled = !full;
  const field = h('input', { name: 'address', readonly: 'readonly', placeholder: 'Finding a free address…' }) as HTMLInputElement;
  field.value = full;
  let addressRow: HTMLElement;
  if (d.custom) {
    const name = h('input', { name: 'localPart', maxlength: '64', autocomplete: 'off', placeholder: 'your-chosen-name', oninput: () => { d.customName = name.value; } }) as HTMLInputElement;
    name.value = d.customName;
    addressRow = h('div', { class: 'row' },
      h('label', {}, 'Name', name),
      h('label', {}, 'Domain', domain),
      h('div', { class: 'address-actions' },
        h('button', { type: 'button', class: 'link', onclick: () => { d.custom = false; void newSuggestion(); } }, 'Use a random address')));
  } else {
    addressRow = h('div', { class: 'row' },
      h('label', { class: 'address' }, 'Address', h('div', { class: 'input-group' }, field, regenerate, copy)),
      h('label', {}, 'Domain', domain),
      me.settings.allowCustomLocalPart ? h('div', { class: 'address-actions' },
        h('button', { type: 'button', class: 'link', onclick: () => { d.custom = true; renderForm(); } }, 'Choose my own name')) : null);
  }

  const note = h('input', { name: 'note', placeholder: 'e.g. online shop', maxlength: '200', oninput: () => { d.note = note.value; } }) as HTMLInputElement;
  note.value = d.note;
  const tag = tagInput(d.tag, (v) => { d.tag = v; });

  const maxDays = me.settings.maxAliasLifetimeDays;
  const capped = maxDays > 0;
  const expires = h('input', {
    type: 'date', name: 'expiresOn', min: localDate(addDays(1)),
    ...(capped ? { max: localDate(addDays(maxDays - 1)), required: 'required' } : {}),
    oninput: () => { d.expiresOn = expires.value; },
  }) as HTMLInputElement;
  expires.value = d.expiresOn;

  const canSubmit = d.custom ? true : !!d.suggestion;
  const submit = h('button', { type: 'submit' }, d.busy ? 'Creating…' : 'Create alias') as HTMLButtonElement;
  submit.disabled = d.busy || !canSubmit;

  formEl.replaceChildren(h('form', {
    class: 'card',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const localPart = d.custom ? d.customName.trim() : d.suggestion;
      if (!localPart) return setMessage('error', d.custom ? 'Enter a name, or use a random address.' : 'Wait for a suggestion.');
      d.busy = true;
      renderForm();
      try {
        const alias = await api.create({
          domain: d.domain,
          localPart,
          note: d.note.trim() || undefined,
          tag: d.tag.trim() || undefined,
          expiresAt: d.expiresOn ? endOfDayIso(d.expiresOn) : undefined,
        });
        const until = alias.expiresAt ? ` It stops working after ${shortDate(alias.expiresAt)}.` : '';
        setMessage('info', `${alias.address} is ready to use.${until}`);
        d.note = '';
        d.tag = '';
        d.customName = '';
        d.custom = false;
        d.busy = false;
        await refresh();
        void newSuggestion();
      } catch (err) {
        d.busy = false;
        setMessage('error', errorText(err, 'Something went wrong.'));
        // Someone took the suggestion in the meantime: offer a fresh one automatically.
        if (err instanceof ApiError && err.code === 'address_taken' && !d.custom) void newSuggestion();
        else renderForm();
      }
    },
  },
    h('h2', {}, 'New alias'),
    addressRow,
    h('div', { class: 'row' },
      h('label', {}, 'Note', note),
      h('label', {}, 'Tag (optional)', tag, h('span', { class: 'hint' }, TAG_HINT))),
    h('div', { class: 'row' },
      h('label', {}, capped ? 'Expires on' : 'Expires on (leave blank for never)', expires,
        h('span', { class: 'hint' }, 'Mail is refused from the end of this day.'))),
    submit));
}

boot().catch((err) => {
  app.replaceChildren(h('p', { class: 'banner error' }, `Could not start: ${(err as Error).message}`));
});
