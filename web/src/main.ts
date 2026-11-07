import { Alias, Api, ApiError, Me } from './api';
import { InteractionRequiredAuthError } from '@azure/msal-browser';
import { Auth, RuntimeConfig } from './auth';
import { MailFolder, listMailFolders } from './folders';
import { StatusPoller } from './poll';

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
const PENDING = new Set(['Pending', 'Removing']);
// Keep polling until a new alias's folder rule has been applied too (same worker pass, moments later).
const busy = (a: Alias) => PENDING.has(a.status) || (a.status === 'Active' && a.ruleStatus === 'Pending');

let api: Api;
let auth: Auth;
let me: Me;
let aliases: Alias[] = [];
let message: { kind: 'error' | 'info'; text: string } | undefined;
let showRemoved = false;
/** The alias being edited; status polling holds off re-rendering the list meanwhile. */
interface Edit {
  address: string;
  note: string;
  expiresOn: string; // yyyy-mm-dd in the user's time zone; '' = never
  folder: string; // FOLDER_KEEP, '' = Inbox, or an index into folders
  saving: boolean;
}
let editing: Edit | undefined;
/** Address whose action menu is open. */
let menuFor: string | undefined;
const FOLDER_KEEP = 'keep'; // current folder isn't in the loaded list (renamed, too deep, or not loaded yet)

/** Form state lives outside the DOM so re-renders never lose what the user typed or was offered. */
interface Draft {
  domain: string;
  suggestion?: string; // free random local part offered by the API
  suggesting: boolean;
  custom: boolean;
  customName: string;
  note: string;
  expiresOn: string; // yyyy-mm-dd in the user's time zone; '' = never
  folder: string; // index into folders, '' = leave in the Inbox
  busy: boolean;
  copied: boolean; // brief "Copied" feedback on the copy button
}

/** The user's mail folders for the "Deliver to" picker; loaded once per page. */
type FolderState = { kind: 'idle' | 'loading' | 'consent' } | { kind: 'error'; message: string } | { kind: 'ready'; list: MailFolder[] };
let folders: FolderState = { kind: 'idle' };

async function loadFolders() {
  if (folders.kind === 'loading' || folders.kind === 'ready') return;
  folders = { kind: 'loading' };
  renderForm();
  try {
    folders = { kind: 'ready', list: await listMailFolders(await auth.graphToken()) };
  } catch (err) {
    folders = err instanceof InteractionRequiredAuthError ? { kind: 'consent' } : { kind: 'error', message: (err as Error).message };
  }
  if (editing) syncEditFolder(editing);
  renderForm();
  renderList();
}
let draft: Draft | undefined;
let suggestSeq = 0;

// Page regions, so status polling refreshes only the list and never disturbs the form.
const bannerEl = h('div');
const formEl = h('div');
const listEl = h('div');

const poller = new StatusPoller(async () => {
  aliases = await api.list();
  if (!editing) renderList(); // never wipe out a half-finished edit
  return aliases.some(busy);
});

const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return d; };

/** End of the chosen day in the user's own time zone, with an explicit offset. */
function endOfDayIso(yyyyMmDd: string): string {
  const [y, m, d] = yyyyMmDd.split('-').map(Number);
  const off = -new Date(y, m - 1, d, 23, 59, 59).getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `${yyyyMmDd}T23:59:59${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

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
    if (seq === suggestSeq) setMessage('error', err instanceof ApiError ? err.message : 'Could not get a suggestion.');
  } finally {
    if (seq === suggestSeq) { draft.suggesting = false; renderForm(); }
  }
}

function setMessage(kind: 'error' | 'info', text: string) {
  message = { kind, text };
  renderBanner();
}

async function boot() {
  const cfg = (await fetch('/config.json', { cache: 'no-cache' }).then((r) => r.json())) as RuntimeConfig;
  auth = await Auth.create(cfg);
  if (!auth.account) {
    app.replaceChildren(
      h('section', { class: 'card hero' },
        h('img', { class: 'hero-mark', src: '/favicon.svg', alt: '' }),
        h('h2', {}, 'Your inbox, without your address'),
        h('p', {}, 'Create disposable aliases that deliver to your mailbox. Hand them out freely and switch any of them off when you want.'),
        h('button', { onclick: () => auth.signIn() }, 'Sign in with your organisation account'),
        h('span', { class: 'hint' }, 'Passkeys work if your organisation has enabled them.')),
    );
    return;
  }
  const displayName = auth.account.name ?? auth.account.username;
  accountBox.replaceChildren(
    h('span', { class: 'avatar', 'aria-hidden': 'true' }, displayName.trim().charAt(0).toUpperCase() || '?'),
    h('span', { class: 'account-name', title: auth.account.username }, displayName),
    h('button', { class: 'link', onclick: () => auth.signOut() }, 'Sign out'));
  api = new Api(auth);
  await refresh();
}

async function refresh() {
  me = await api.me();
  aliases = me.eligible ? await api.list() : [];
  if (!me.eligible) {
    app.replaceChildren(h('section', { class: 'card' }, h('p', {}, `Your account is not eligible for aliases (${me.reason ?? 'unknown'}). Contact your administrator.`)));
    return;
  }
  if (!app.contains(formEl)) app.replaceChildren(bannerEl, formEl, listEl);
  const firstLoad = !draft;
  draft ??= {
    domain: me.domains[0], suggesting: false, custom: false, customName: '', note: '', folder: '', busy: false, copied: false,
    // With a maximum lifetime configured there is no "never": default to the latest allowed date.
    expiresOn: me.maxAliasLifetimeDays > 0 ? localDate(addDays(me.maxAliasLifetimeDays - 1)) : '',
  };
  renderBanner();
  renderForm();
  renderList();
  if (firstLoad && me.creationEnabled) void newSuggestion();
  if (firstLoad && me.creationEnabled && me.allowFolderRules) void loadFolders();
  if (aliases.some(busy)) poller.start();
}

function renderBanner() {
  bannerEl.replaceChildren(...(message ? [h('p', { class: `banner ${message.kind}`, role: 'status' }, message.text)] : []));
}

/** Element to focus after the next list render (the list is rebuilt on every change). */
let focusAfterRender: string | undefined;

function renderList() {
  // Keep focus where it was across re-renders, e.g. when the folder list arrives mid-edit.
  const active = document.activeElement as HTMLElement | null;
  const keep = !focusAfterRender && active && listEl.contains(active) ? active.dataset.focus : undefined;
  const removed = aliases.filter((a) => a.status === 'Removed').length;
  const shown = showRemoved ? aliases : aliases.filter((a) => a.status !== 'Removed');
  listEl.replaceChildren(h('section', { class: 'card' },
    h('div', { class: 'list-head' },
      h('h2', {}, 'Your aliases'),
      removed ? h('button', {
        type: 'button', class: 'link', 'aria-pressed': String(showRemoved),
        onclick: () => { showRemoved = !showRemoved; renderList(); },
      }, showRemoved ? 'Hide removed' : `Show removed (${removed})`) : null),
    h('p', { class: 'muted' }, `${me.quotas.active} of ${me.quotas.activeMax} active · ${me.quotas.today} of ${me.quotas.todayMax} created today`),
    shown.length ? h('ul', { class: 'aliases' }, ...shown.map(renderAlias))
      : h('p', { class: 'muted' }, aliases.length ? 'No active aliases.' : 'No aliases yet.')));
  const target = focusAfterRender ?? (keep ? `[data-focus="${CSS.escape(keep)}"]` : undefined);
  focusAfterRender = undefined;
  if (target) listEl.querySelector<HTMLElement>(target)?.focus();
}

// ------------------------------------------------------------------ action menu

const canRemove = (a: Alias) => a.status === 'Active' || a.status === 'RemoveFailed' || a.status === 'Failed';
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
  trigger.dataset.focus = `menu:${a.address}`; // status polling re-renders the list; keep focus here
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
  if (!confirm(`Remove ${a.address}? Mail sent to it will bounce.`)) return;
  try {
    await api.remove(a.address);
    setMessage('info', `${a.address} is being removed.`);
    await refresh();
  } catch (err) {
    setMessage('error', err instanceof ApiError ? err.message : 'Something went wrong.');
  }
}

// ------------------------------------------------------------------ editing

const sameFolder = (a: string[], b: string) => a.join('\\').toLowerCase() === b.toLowerCase();
const isLive = (a: Alias) => a.status === 'Active' || a.status === 'Pending';

/** Points the edit's folder at the alias's current folder in the loaded list, once there is one. */
function syncEditFolder(e: Edit) {
  const a = aliases.find((x) => x.address === e.address);
  if (e.folder !== FOLDER_KEEP || !a?.folderPath || folders.kind !== 'ready') return;
  const i = folders.list.findIndex((f) => sameFolder(f.path, a.folderPath!));
  if (i >= 0) e.folder = String(i);
}

function startEdit(a: Alias) {
  editing = {
    address: a.address,
    note: a.note ?? '',
    expiresOn: a.expiresAt ? localDate(new Date(a.expiresAt)) : '',
    folder: a.folderPath ? FOLDER_KEEP : '',
    saving: false,
  };
  syncEditFolder(editing);
  focusAfterRender = '[data-focus="edit-note"]';
  renderList();
  if (me.allowFolderRules && a.status === 'Active') void loadFolders();
}

function endEdit() {
  const address = editing?.address;
  editing = undefined;
  if (address) focusAfterRender = `.menu-trigger[data-for="${CSS.escape(address)}"]`;
  renderList();
  if (aliases.some(busy)) poller.start(); // catch up on anything polling held back
}

/** Builds the PATCH body from what actually changed, so untouched fields are never re-validated. */
function editChanges(e: Edit, a: Alias): { note?: string; expiresAt?: string | null; folder?: string[] } {
  const out: { note?: string; expiresAt?: string | null; folder?: string[] } = {};
  const note = e.note.trim();
  if (note !== (a.note ?? '')) out.note = note;
  if (isLive(a)) {
    const was = a.expiresAt ? localDate(new Date(a.expiresAt)) : '';
    if (e.expiresOn !== was) out.expiresAt = e.expiresOn ? endOfDayIso(e.expiresOn) : null;
  }
  if (a.status === 'Active' && e.folder !== FOLDER_KEEP) {
    const path = e.folder === '' || folders.kind !== 'ready' ? [] : folders.list[Number(e.folder)]?.path ?? [];
    const changed = path.length ? !a.folderPath || !sameFolder(path, a.folderPath) : !!a.folderPath;
    if (changed) out.folder = path;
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
    if (changes.folder) {
      const where = changes.folder.length ? changes.folder.join(' › ') : 'the Inbox';
      setMessage('info', `Mail to ${a.address} will go to ${where} once your mailbox rule is updated, usually within a few minutes.`);
    } else {
      setMessage('info', `Saved changes to ${a.address}.`);
    }
    endEdit();
  } catch (err) {
    e.saving = false;
    setMessage('error', err instanceof ApiError ? err.message : 'Could not save your changes.');
    renderList();
  }
}

function renderEditor(e: Edit, a: Alias): HTMLElement {
  const disabled = e.saving;
  const note = h('input', {
    name: 'note', maxlength: '200', placeholder: 'e.g. online shop', 'data-focus': 'edit-note',
    oninput: () => { e.note = note.value; },
  }) as HTMLInputElement;
  note.value = e.note;
  note.disabled = disabled;

  // Expiry: the lifetime cap counts from when the alias was created, not from today.
  const capped = me.maxAliasLifetimeDays > 0;
  const created = new Date(a.createdAt);
  const tomorrow = localDate(addDays(1));
  const latest = localDate(new Date(created.getTime() + (me.maxAliasLifetimeDays - 1) * 86_400_000));
  const current = a.expiresAt ? localDate(new Date(a.expiresAt)) : '';
  const expires = h('input', {
    type: 'date', name: 'expiresOn', 'data-focus': 'edit-expires',
    // Never make the alias's current date invalid (e.g. it ends today, or the cap was lowered since).
    min: current && current < tomorrow ? current : tomorrow,
    ...(capped ? { max: current > latest ? current : latest, required: 'required' } : {}),
    oninput: () => { e.expiresOn = expires.value; },
  }) as HTMLInputElement;
  expires.value = e.expiresOn;
  expires.disabled = disabled || !isLive(a);

  let folderRow: HTMLElement | null = null;
  if (me.allowFolderRules || a.folderPath) {
    let control: HTMLElement;
    let hint = 'Mail to this alias is moved to the folder by an "Anonymail - Move to …" rule in your mailbox.';
    if (a.status !== 'Active') {
      control = h('span', { class: 'muted' }, a.folderPath ? a.folderPath.split('\\').join(' › ') : 'Inbox');
      hint = a.status === 'Pending' ? 'You can change the folder once the alias is active.' : 'The folder can no longer be changed.';
    } else if (folders.kind === 'ready' || !me.allowFolderRules) {
      const list = folders.kind === 'ready' ? folders.list : [];
      const select = h('select', { name: 'folder', 'data-focus': 'edit-folder', onchange: () => { e.folder = select.value; } },
        h('option', { value: '' }, "Inbox (don't move)"),
        e.folder === FOLDER_KEEP && a.folderPath ? h('option', { value: FOLDER_KEEP }, a.folderPath.split('\\').join(' › ')) : null,
        ...(me.allowFolderRules ? list.map((f, i) => h('option', { value: String(i) }, f.label)) : [])) as HTMLSelectElement;
      select.value = e.folder;
      select.disabled = disabled;
      control = select;
      if (!me.allowFolderRules) hint = 'Folder rules are turned off; you can only move mail back to the Inbox.';
    } else if (folders.kind === 'consent') {
      control = h('button', { type: 'button', class: 'secondary', onclick: () => void auth.consentGraph() }, 'Allow access to my folder list');
    } else if (folders.kind === 'error') {
      control = h('span', { class: 'error-text' }, folders.message);
    } else {
      control = h('span', { class: 'muted' }, 'Loading your folders…');
    }
    folderRow = h('div', { class: 'row' }, h('label', {}, 'Deliver to', control, h('span', { class: 'hint' }, hint)));
  }

  const save = h('button', { type: 'submit' }, e.saving ? 'Saving…' : 'Save changes') as HTMLButtonElement;
  save.disabled = disabled;
  return h('form', {
    class: 'edit-panel', 'aria-label': `Edit ${a.address}`,
    onsubmit: (ev: Event) => { ev.preventDefault(); void saveEdit(); },
    onkeydown: (ev: Event) => { if ((ev as KeyboardEvent).key === 'Escape' && !e.saving) { ev.preventDefault(); endEdit(); } },
  },
    h('div', { class: 'row' },
      h('label', {}, 'Note', note),
      h('label', {}, capped ? 'Expires on' : 'Expires on (leave blank for never)', expires,
        h('span', { class: 'hint' }, isLive(a)
          ? `Stops working after the end of this day${capped ? `; at most ${me.maxAliasLifetimeDays} days after it was created` : ''}.`
          : 'The expiry can no longer be changed.'))),
    folderRow,
    h('div', { class: 'edit-actions' },
      save,
      h('button', { type: 'button', class: 'link', onclick: () => endEdit() }, 'Cancel')));
}

function renderForm() {
  if (!me.creationEnabled || !draft) {
    formEl.replaceChildren(h('section', { class: 'card' }, h('p', {}, 'Creating new aliases is paused. Your existing aliases keep receiving mail, and you can still remove them.')));
    return;
  }
  const d = draft;

  const domain = h('select', { name: 'domain', onchange: () => { d.domain = domain.value; if (!d.custom) void newSuggestion(); } },
    ...me.domains.map((x) => h('option', { value: x }, x))) as HTMLSelectElement;
  domain.value = d.domain;

  // Address: a checked-free random suggestion by default, which can be regenerated at will.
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
      me.allowCustomLocalPart ? h('div', { class: 'address-actions' },
        h('button', { type: 'button', class: 'link', onclick: () => { d.custom = true; renderForm(); } }, 'Choose my own name')) : null);
  }

  const note = h('input', { name: 'note', placeholder: 'e.g. online shop', maxlength: '200', oninput: () => { d.note = note.value; } }) as HTMLInputElement;
  note.value = d.note;

  const capped = me.maxAliasLifetimeDays > 0;
  const expires = h('input', {
    type: 'date', name: 'expiresOn', min: localDate(addDays(1)),
    ...(capped ? { max: localDate(addDays(me.maxAliasLifetimeDays - 1)), required: 'required' } : {}),
    oninput: () => { d.expiresOn = expires.value; },
  }) as HTMLInputElement;
  expires.value = d.expiresOn;

  let folderRow: HTMLElement | null = null;
  if (me.allowFolderRules) {
    let control: HTMLElement;
    if (folders.kind === 'ready') {
      const select = h('select', { name: 'folder', onchange: () => { d.folder = select.value; } },
        h('option', { value: '' }, "Inbox (don't move)"),
        ...folders.list.map((f, i) => h('option', { value: String(i) }, f.label))) as HTMLSelectElement;
      select.value = d.folder;
      control = select;
    } else if (folders.kind === 'consent') {
      control = h('button', { type: 'button', class: 'secondary', onclick: () => void auth.consentGraph() }, 'Allow access to my folder list');
    } else if (folders.kind === 'error') {
      control = h('span', { class: 'error-text' }, folders.message);
    } else {
      control = h('span', { class: 'muted' }, 'Loading your folders…');
    }
    folderRow = h('div', { class: 'row' },
      h('label', {}, 'Deliver to', control,
        h('span', { class: 'hint' }, 'Mail to this alias is moved to the folder by an "Anonymail - Move to …" rule in your mailbox.')));
  }

  const canSubmit = d.custom ? true : !!d.suggestion;
  const submit = h('button', { type: 'submit' }, d.busy ? 'Creating…' : 'Create alias') as HTMLButtonElement;
  submit.disabled = d.busy || !canSubmit;

  formEl.replaceChildren(h('form', {
    class: 'card',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const localPart = d.custom ? d.customName.trim() : d.suggestion;
      if (!localPart) return setMessage('error', d.custom ? 'Enter a name, or use a random address.' : 'Wait for a suggestion.');
      const folder = folders.kind === 'ready' && d.folder !== '' ? folders.list[Number(d.folder)]?.path : undefined;
      d.busy = true;
      renderForm();
      try {
        const res = await api.create({
          domain: d.domain,
          localPart,
          note: d.note.trim() || undefined,
          expiresAt: d.expiresOn ? endOfDayIso(d.expiresOn) : undefined,
          folder,
        });
        const until = res.alias.expiresAt ? ` It stops working after ${new Date(res.alias.expiresAt).toLocaleDateString()}.` : '';
        setMessage('info', `${res.alias.address} is being set up. It usually works within a few minutes.${until}`);
        d.note = '';
        d.customName = '';
        d.custom = false;
        d.busy = false;
        await refresh();
        void newSuggestion();
      } catch (err) {
        d.busy = false;
        setMessage('error', err instanceof ApiError ? err.message : 'Something went wrong.');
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
      h('label', {}, capped ? 'Expires on' : 'Expires on (leave blank for never)', expires,
        h('span', { class: 'hint' }, 'Stops working after the end of this day; removed overnight.'))),
    folderRow,
    submit));
}

function renderAlias(a: Alias): HTMLElement {
  const isEditing = editing?.address === a.address;
  return h('li', { class: `alias ${a.status.toLowerCase()}${isEditing ? ' editing' : ''}` },
    h('div', { class: 'alias-body' },
      h('code', {}, a.address),
      h('span', { class: 'badge' }, a.status),
      isEditing ? renderEditor(editing!, a) : null,
      !isEditing && a.note ? h('div', { class: 'muted' }, a.note) : null,
      !isEditing && a.expiresAt ? h('div', { class: 'muted' }, `Expires ${new Date(a.expiresAt).toLocaleDateString()}`) : null,
      a.lastError ? h('div', { class: 'error-text' }, a.lastError) : null,
      isEditing ? null : renderFolder(a)),
    isEditing ? null : renderMenu(a));
}

/** Destination folder and the state of its inbox rule, while the alias is (or is becoming) live. */
function renderFolder(a: Alias): HTMLElement | null {
  if (!a.folderPath || a.status === 'Removed' || a.status === 'Failed') return null;
  const where = `Moved to ${a.folderPath.split('\\').join(' › ')}`;
  if (a.ruleStatus === 'Failed' || a.ruleStatus === 'Missing') {
    return h('div', { class: a.ruleStatus === 'Failed' ? 'error-text' : 'muted' }, `${where}: ${a.ruleError ?? 'rule not applied'}`);
  }
  return h('div', { class: 'muted' }, a.ruleStatus === 'Applied' ? where : `${where} (setting up the rule…)`);
}

boot().catch((err) => {
  app.replaceChildren(h('p', { class: 'banner error' }, `Could not start: ${(err as Error).message}`));
});
