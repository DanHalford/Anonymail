import { beforeEach, describe, expect, it } from 'vitest';
import { createAlias, listAliases, removeAlias, suggestAddress, updateAlias, userQuotaUsage } from '../src/aliases';
import { loadConfig } from '../src/config';
import { handleEmail, REJECT_REASON } from '../src/routing';
import { runHousekeeping } from '../src/scheduled';
import { makeDb } from './d1';

const base = {
  ALIAS_DOMAINS: 'contoso-mail.com',
  ACCESS_TEAM_DOMAIN: 'contoso.cloudflareaccess.com',
  ACCESS_AUD: 'aud',
  CF_ACCOUNT_ID: 'acct',
};
const cfg = loadConfig(base);
const pat = { userId: 'sub-pat', email: 'pat@contoso.com' };
const sam = { userId: 'sub-sam', email: 'sam@contoso.com' };

let env: ReturnType<typeof makeDb>['env'];
let db: ReturnType<typeof makeDb>['db'];

function addDestination(user: { userId: string; email: string }, verified = true) {
  db.prepare('INSERT INTO destinations VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(user.userId, user.email, user.email, `cf-${user.userId}`, verified ? '2026-12-01T00:00:00Z' : null, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
}

beforeEach(() => {
  ({ env, db } = makeDb());
  addDestination(pat);
  addDestination(sam);
});

function fakeMessage(to: string, from = 'News <news@shop.example>') {
  const m = {
    to, from: 'bounce@mailer.example', headers: new Headers({ from }),
    forwarded: [] as { to: string; headers: Headers }[], rejected: undefined as string | undefined,
    async forward(rcpt: string, headers?: Headers) { m.forwarded.push({ to: rcpt, headers: headers ?? new Headers() }); },
    setReject(reason: string) { m.rejected = reason; },
  };
  return m;
}

function fakeCtx() {
  const pending: Promise<unknown>[] = [];
  return { ctx: { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} }, done: () => Promise.all(pending) };
}

async function deliver(to: string) {
  const msg = fakeMessage(to);
  const { ctx, done } = fakeCtx();
  await handleEmail(msg as unknown as ForwardableEmailMessage, env, ctx as unknown as ExecutionContext);
  await done();
  return msg;
}

describe('creating aliases', () => {
  it('creates a live alias and lists it', async () => {
    const a = await createAlias(pat, { note: 'Qantas', tag: 'Travel' }, cfg, env);
    expect(a).toMatchObject({ status: 'Active', note: 'Qantas', tag: 'Travel', domain: 'contoso-mail.com', receivedCount: 0 });
    expect((await listAliases(env, pat.userId)).map((x) => x.address)).toEqual([a.address]);
    expect(await listAliases(env, sam.userId)).toEqual([]);
  });

  it('needs a verified destination', async () => {
    const lee = { userId: 'sub-lee', email: 'lee@contoso.com' };
    await expect(createAlias(lee, {}, cfg, env)).rejects.toMatchObject({ code: 'no_destination' });
    addDestination(lee, false);
    // No API token in tests, so the verification refresh can't succeed and the row stays unverified.
    await expect(createAlias(lee, {}, cfg, env)).rejects.toMatchObject({ code: 'destination_unverified' });
  });

  it('never reissues an address, even after removal', async () => {
    const custom = loadConfig({ ...base, ALLOW_CUSTOM_LOCAL_PART: 'true' });
    await createAlias(pat, { localPart: 'shopping' }, custom, env);
    await expect(createAlias(sam, { localPart: 'shopping' }, custom, env)).rejects.toMatchObject({ code: 'address_taken' });
    await removeAlias(pat, 'shopping@contoso-mail.com', env);
    await expect(createAlias(sam, { localPart: 'shopping' }, custom, env)).rejects.toMatchObject({ code: 'address_taken' });
  });

  it('refuses custom names unless allowed', async () => {
    await expect(createAlias(pat, { localPart: 'shopping' }, cfg, env)).rejects.toMatchObject({ code: 'custom_not_allowed' });
    const s = await suggestAddress(env, undefined, cfg);
    await expect(createAlias(pat, { localPart: s.localPart }, cfg, env)).resolves.toMatchObject({ address: s.address });
  });

  it('enforces the active, daily and monthly limits', async () => {
    const active = loadConfig({ ...base, MAX_ACTIVE_ALIASES_PER_USER: '2' });
    const a = await createAlias(pat, {}, active, env);
    await createAlias(pat, {}, active, env);
    await expect(createAlias(pat, {}, active, env)).rejects.toMatchObject({ code: 'alias_limit' });
    await removeAlias(pat, a.address, env); // removing frees an active slot
    await expect(createAlias(pat, {}, active, env)).resolves.toBeTruthy();

    const daily = loadConfig({ ...base, MAX_CREATIONS_PER_USER_PER_DAY: '3' });
    await expect(createAlias(pat, {}, daily, env)).rejects.toMatchObject({ code: 'daily_limit' }); // removed ones still count
    await expect(createAlias(sam, {}, daily, env)).resolves.toBeTruthy();

    const monthly = loadConfig({ ...base, MAX_CREATIONS_PER_MONTH: '4' });
    await expect(createAlias(sam, {}, monthly, env)).rejects.toMatchObject({ code: 'monthly_limit' });
  });

  it('reports quota use for the page', async () => {
    const a = await createAlias(pat, {}, cfg, env);
    await createAlias(pat, {}, cfg, env);
    await removeAlias(pat, a.address, env);
    expect(await userQuotaUsage(env, pat.userId)).toEqual({ active: 1, today: 2 });
    expect(await userQuotaUsage(env, sam.userId)).toEqual({ active: 0, today: 0 });
  });

  it('honours the pause switch', async () => {
    await expect(createAlias(pat, {}, loadConfig({ ...base, CREATION_ENABLED: 'false' }), env)).rejects.toMatchObject({ code: 'creation_suspended' });
  });
});

describe('mail delivery', () => {
  it('forwards to the verified destination and counts it', async () => {
    const a = await createAlias(pat, { tag: 'Shopping' }, cfg, env);
    const local = a.address.split('@')[0];
    const msg = await deliver(`${local}+promo@CONTOSO-MAIL.com`);
    expect(msg.rejected).toBeUndefined();
    expect(msg.forwarded).toHaveLength(1);
    expect(msg.forwarded[0].to).toBe('pat@contoso.com');
    expect(msg.forwarded[0].headers.get('X-Anonymail-Alias')).toBe(a.address);
    expect(msg.forwarded[0].headers.get('X-Anonymail-Tag')).toBe('Shopping');
    const [row] = await listAliases(env, pat.userId);
    expect(row).toMatchObject({ receivedCount: 1, lastSenderDomain: 'shop.example' });
  });

  it('rejects unknown and removed addresses the same way', async () => {
    expect((await deliver('nobody@contoso-mail.com')).rejected).toBe(REJECT_REASON);
    const a = await createAlias(pat, {}, cfg, env);
    await removeAlias(pat, a.address, env);
    const msg = await deliver(a.address);
    expect(msg.rejected).toBe(REJECT_REASON);
    expect(msg.forwarded).toHaveLength(0);
    expect((await listAliases(env, pat.userId))[0]).toMatchObject({ status: 'Removed', rejectedCount: 1 });
  });
});

describe('editing and expiry', () => {
  it('updates fields, and refuses to edit another user’s alias', async () => {
    const a = await createAlias(pat, {}, cfg, env);
    await expect(updateAlias(pat, a.address, { tag: 'News', note: 'Paper' }, cfg, env)).resolves.toMatchObject({ tag: 'News', note: 'Paper' });
    expect(await updateAlias(sam, a.address, { note: 'mine' }, cfg, env)).toBeUndefined();
    expect(await removeAlias(sam, a.address, env)).toBeUndefined();
  });

  it('marks expired aliases Removed and refuses their mail before that', async () => {
    const a = await createAlias(pat, {}, cfg, env);
    db.prepare("UPDATE aliases SET expires_at = '2026-01-01T00:00:00.000Z' WHERE address = ?").run(a.address);
    expect((await listAliases(env, pat.userId))[0].status).toBe('Expired');
    expect((await deliver(a.address)).rejected).toBe(REJECT_REASON);

    const result = await runHousekeeping(env, cfg);
    expect(result.expired).toBe(1);
    expect((await listAliases(env, pat.userId))[0]).toMatchObject({ status: 'Removed', removedReason: 'expiry' });
    const audit = db.prepare("SELECT action FROM audit WHERE target = ? ORDER BY id").all(a.address).map((r) => r.action);
    expect(audit).toEqual(['alias.created', 'alias.expired']);
  });
});
