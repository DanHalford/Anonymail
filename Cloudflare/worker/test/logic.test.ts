import { describe, expect, it } from 'vitest';
import { generateLocalPart, isGeneratedLocalPart, randomInt, resolveExpiry, validateDomain, validateLocalPart } from '../src/alias';
import { AliasRow, normaliseTag, planAliasEdit, quotaWindows, statusOf } from '../src/aliases';
import { checkCaller } from '../src/auth';
import { loadConfig } from '../src/config';
import { chooseDestinationEmail } from '../src/destinations';
import { decideRoute, normaliseRecipient, RouteRow, senderDomain } from '../src/routing';

const cfg = loadConfig({
  ALIAS_DOMAINS: 'contoso-mail.com, other-mail.com',
  ACCESS_TEAM_DOMAIN: 'contoso.cloudflareaccess.com',
  ACCESS_AUD: 'aud',
  CF_ACCOUNT_ID: 'acct',
  ALLOWED_DESTINATION_DOMAINS: 'contoso.com',
  MAX_ALIAS_LIFETIME_DAYS: '90',
});
const caller = { userId: 'sub-1', email: 'pat@contoso.com' };

describe('config', () => {
  it('requires the Access settings unless developing locally', () => {
    expect(() => loadConfig({ ALIAS_DOMAINS: 'a.com', CF_ACCOUNT_ID: 'x' })).toThrow(/ACCESS_TEAM_DOMAIN/);
    expect(loadConfig({ ALIAS_DOMAINS: 'a.com', CF_ACCOUNT_ID: 'x', DEV_USER_EMAIL: 'Me@Example.com' }).devUserEmail).toBe('me@example.com');
  });
  it('rejects malformed numbers', () => {
    expect(() => loadConfig({ ALIAS_DOMAINS: 'a.com', CF_ACCOUNT_ID: 'x', DEV_USER_EMAIL: 'a@b.c', MAX_CREATIONS_PER_MONTH: '10x' })).toThrow();
  });
});

describe('alias naming (same rules as the Azure edition)', () => {
  it('generates valid, recognisable local parts', () => {
    for (let i = 0; i < 200; i++) {
      const lp = generateLocalPart();
      expect(validateLocalPart(lp, cfg)).toBe(lp);
      expect(isGeneratedLocalPart(lp)).toBe(true);
    }
    expect(isGeneratedLocalPart('john-smith-12')).toBe(false);
  });
  it('randomInt stays in range', () => {
    const seen = new Set<number>();
    for (let i = 0; i < 1000; i++) seen.add(randomInt(7));
    expect([...seen].sort()).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
  it('rejects reserved names and unknown domains', () => {
    expect(() => validateLocalPart('postmaster', cfg)).toThrow(/reserved/);
    expect(() => validateDomain('example.com', cfg)).toThrow();
    expect(validateDomain('Contoso-Mail.com', cfg)).toBe('contoso-mail.com');
  });
  it('caps expiry at the maximum lifetime', () => {
    const now = new Date('2026-12-01T00:00:00Z');
    expect(resolveExpiry(undefined, cfg, now)).toBe('2027-03-01T00:00:00.000Z');
    expect(() => resolveExpiry('2027-06-01T00:00:00Z', cfg, now)).toThrow(/no later than/);
  });
});

describe('routing', () => {
  const now = new Date('2026-12-15T00:00:00Z');
  const row: RouteRow = {
    address: 'quiet-otter-07@contoso-mail.com', status: 'Active', expires_at: null, tag: 'Shopping',
    destination: 'pat@contoso.com', verified_at: '2026-12-01T00:00:00Z',
  };
  it('normalises the recipient and strips +subaddresses', () => {
    expect(normaliseRecipient(' Quiet-Otter-07+News@Contoso-Mail.com ')).toBe('quiet-otter-07@contoso-mail.com');
    expect(normaliseRecipient('+x@d.com')).toBe('+x@d.com');
  });
  it('forwards a live alias with the alias and tag headers', () => {
    expect(decideRoute(row, now)).toEqual({
      kind: 'forward', address: row.address, to: 'pat@contoso.com',
      headers: { 'X-Anonymail-Alias': row.address, 'X-Anonymail-Tag': 'Shopping' },
    });
    expect(decideRoute({ ...row, tag: null }, now)).toMatchObject({ headers: { 'X-Anonymail-Alias': row.address } });
  });
  it('rejects unknown, removed, expired and undeliverable aliases', () => {
    expect(decideRoute(null, now)).toEqual({ kind: 'reject', why: 'unknown' });
    expect(decideRoute({ ...row, status: 'Removed' }, now)).toMatchObject({ kind: 'reject', why: 'removed' });
    expect(decideRoute({ ...row, expires_at: '2026-12-15T00:00:00Z' }, now)).toMatchObject({ kind: 'reject', why: 'expired' });
    expect(decideRoute({ ...row, expires_at: '2026-12-15T00:00:01Z' }, now).kind).toBe('forward');
    expect(decideRoute({ ...row, verified_at: null }, now)).toMatchObject({ kind: 'reject', why: 'no_destination' });
  });
  it('extracts the sender domain from a From header', () => {
    expect(senderDomain('"Qantas" <News@Email.Qantas.com>')).toBe('email.qantas.com');
    expect(senderDomain('shop@example.com')).toBe('example.com');
    expect(senderDomain('undisclosed')).toBeUndefined();
    expect(senderDomain(null)).toBeUndefined();
  });
});

describe('identity and destinations', () => {
  it('requires a person with an email', () => {
    expect(checkCaller({ sub: 's', email: 'Pat@Contoso.com' }, cfg)).toEqual({ userId: 's', email: 'pat@contoso.com' });
    expect(() => checkCaller({ sub: 's' }, cfg)).toThrow(/people/);
  });
  it('enforces ALLOWED_USER_EMAIL_DOMAINS', () => {
    const strict = { ...cfg, allowedUserEmailDomains: ['contoso.com'] };
    expect(() => checkCaller({ sub: 's', email: 'x@gmail.com' }, strict)).toThrow(/not allowed/);
  });
  it('defaults the destination to the sign-in address and limits others', () => {
    expect(chooseDestinationEmail(caller, undefined, cfg)).toBe('pat@contoso.com');
    expect(chooseDestinationEmail(caller, 'Pat.Home@Contoso.com', cfg)).toBe('pat.home@contoso.com');
    expect(() => chooseDestinationEmail(caller, 'pat@gmail.com', cfg)).toThrow(/allowed domain/);
    expect(() => chooseDestinationEmail(caller, 'not an email', cfg)).toThrow(/valid/);
  });
});

describe('editing', () => {
  const now = new Date('2026-12-15T00:00:00Z');
  const row: AliasRow = {
    address: 'a-b-01@contoso-mail.com', domain: 'contoso-mail.com', user_id: 'sub-1', user_email: 'pat@contoso.com',
    note: null, tag: null, status: 'Active', created_at: '2026-12-01T00:00:00.000Z', expires_at: null,
    removed_at: null, removed_reason: null, received_count: 0, rejected_count: 0, last_received_at: null, last_sender_domain: null,
  };
  it('validates tags', () => {
    expect(normaliseTag('  Online   shopping ')).toBe('Online shopping');
    expect(normaliseTag('')).toBeUndefined();
    expect(() => normaliseTag('Ünïcode')).toThrow();
    expect(() => normaliseTag('x'.repeat(41))).toThrow();
  });
  it('changes only the fields sent', () => {
    expect(planAliasEdit(row, { note: 'Qantas', tag: 'Travel' }, cfg, now).changes).toEqual({ note: 'Qantas', tag: 'Travel' });
    expect(planAliasEdit({ ...row, note: 'x' }, { note: '' }, cfg, now).changes).toEqual({ note: null });
    expect(() => planAliasEdit(row, {}, cfg, now)).toThrow(/Nothing/);
  });
  it('counts the lifetime cap from creation', () => {
    expect(planAliasEdit(row, { expiresAt: null }, cfg, now).changes).toEqual({ expires_at: '2027-03-01T00:00:00.000Z' });
    expect(() => planAliasEdit(row, { expiresAt: '2027-03-02T00:00:00Z' }, cfg, now)).toThrow(/no later than/);
  });
  it('allows only note edits once an alias is removed or expired', () => {
    const removed = { ...row, status: 'Removed' as const };
    const expired = { ...row, expires_at: '2026-12-10T00:00:00.000Z' };
    expect(statusOf(expired, now)).toBe('Expired');
    expect(planAliasEdit(removed, { note: 'old' }, cfg, now).changes).toEqual({ note: 'old' });
    expect(() => planAliasEdit(removed, { tag: 'x' }, cfg, now)).toThrow(/removed/);
    expect(() => planAliasEdit(expired, { expiresAt: '2027-01-01T00:00:00Z' }, cfg, now)).toThrow(/expired/);
  });
  it('uses UTC day and month quota windows', () => {
    expect(quotaWindows(new Date('2026-12-15T13:45:00Z'))).toEqual({ day: '2026-12-15T00:00:00.000Z', month: '2026-12-01T00:00:00.000Z' });
  });
});
