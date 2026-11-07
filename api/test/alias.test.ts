import { describe, expect, it } from 'vitest';
import { expiryBucket, generateLocalPart, isGeneratedLocalPart, resolveExpiry, validateDomain, validateLocalPart } from '../src/lib/alias';
import { claimsToCaller } from '../src/lib/auth';
import { loadConfig } from '../src/lib/config';
import { lockIsActive } from '../src/lib/dispatcher';
import { folderKey, resolveFolder } from '../src/lib/folder';
import { AliasRecord, normaliseNote, planAliasEdit } from '../src/lib/aliases';

const TENANT = '11111111-1111-1111-1111-111111111111';
const CLIENT = '22222222-2222-2222-2222-222222222222';
const OID = '33333333-3333-3333-3333-333333333333';

const cfg = loadConfig({
  TENANT_ID: TENANT,
  API_CLIENT_ID: CLIENT,
  ALIAS_DOMAINS: 'alias.example.com, other.example.com',
  EXCHANGE_ORGANIZATION: 'example.onmicrosoft.com',
  WORKER_DISPATCH_ENABLED: 'false',
  MAX_ALIAS_LIFETIME_DAYS: '90',
});

describe('alias naming', () => {
  it('generates valid local parts', () => {
    for (let i = 0; i < 200; i++) expect(validateLocalPart(generateLocalPart(), cfg)).toMatch(/^[a-z]+-[a-z]+-\d{2}$/);
  });
  it('recognises accepted suggestions but not look-alikes', () => {
    expect(isGeneratedLocalPart(generateLocalPart())).toBe(true);
    expect(isGeneratedLocalPart('quiet-otter-07')).toBe(true);
    expect(isGeneratedLocalPart('john-smith-12')).toBe(false);
    expect(isGeneratedLocalPart('quiet-otter-482')).toBe(false);
    expect(isGeneratedLocalPart('quiet-otter-7')).toBe(false);
  });
  it('rejects reserved and malformed names', () => {
    expect(() => validateLocalPart('postmaster', cfg)).toThrow(/reserved/);
    expect(() => validateLocalPart('a..b', cfg)).toThrow();
    expect(() => validateLocalPart('-abc', cfg)).toThrow();
    expect(validateLocalPart('Shop.Deals', cfg)).toBe('shop.deals');
  });
  it('only allows configured domains', () => {
    expect(validateDomain('ALIAS.example.com', cfg)).toBe('alias.example.com');
    expect(() => validateDomain('evil.com', cfg)).toThrow(/not available/);
  });
});

describe('expiry', () => {
  const now = new Date('2026-11-02T00:00:00Z');
  const uncapped = { ...cfg, maxAliasLifetimeDays: 0 };
  it('accepts a future drop-dead date and normalises it to UTC', () => {
    expect(resolveExpiry('2026-12-24T23:59:59+11:00', cfg, now)).toBe('2026-12-24T12:59:59.000Z');
  });
  it('treats no date as "never" unless a maximum lifetime is configured', () => {
    expect(resolveExpiry(undefined, uncapped, now)).toBeUndefined();
    expect(resolveExpiry('', cfg, now)).toBe('2027-01-31T00:00:00.000Z');
  });
  it('rejects past, too-near, too-far and zone-less dates', () => {
    expect(() => resolveExpiry('2026-11-01T23:59:59Z', cfg, now)).toThrow(/future/);
    expect(() => resolveExpiry('2026-11-02T00:30:00Z', cfg, now)).toThrow(/future/);
    expect(() => resolveExpiry('2027-02-01T00:00:00Z', cfg, now)).toThrow(/no later than 2027-01-31/);
    expect(() => resolveExpiry('2026-12-24T23:59:59', uncapped, now)).toThrow(/time zone/);
    expect(() => resolveExpiry('next tuesday', uncapped, now)).toThrow(/ISO 8601/);
  });
  it('buckets by UTC day', () => expect(expiryBucket('2026-12-02T10:00:00.000Z')).toBe('20261202'));
});

describe('token claims', () => {
  const base = { tid: TENANT, oid: OID, scp: 'Aliases.Manage', name: 'Test' };
  it('accepts a delegated token from the tenant', () => {
    expect(claimsToCaller({ ...base, groups: ['ABC'] }, cfg)).toMatchObject({ userId: OID, groups: ['abc'] });
  });
  it('rejects other tenants, app tokens and missing scope', () => {
    expect(() => claimsToCaller({ ...base, tid: '99999999-9999-9999-9999-999999999999' }, cfg)).toThrow(/organisation/);
    expect(() => claimsToCaller({ ...base, idtyp: 'app' }, cfg)).toThrow(/signed-in user/);
    expect(() => claimsToCaller({ ...base, scp: 'User.Read' }, cfg)).toThrow(/scope/);
  });
  it('treats group overage as unknown so Graph is consulted', () => {
    expect(claimsToCaller({ ...base, _claim_names: { groups: 'src1' } }, cfg).groups).toBeUndefined();
  });
});

describe('worker lock', () => {
  const now = Date.parse('2026-11-02T00:30:00Z');
  it('treats idle or stale locks as free', () => {
    expect(lockIsActive(undefined, 20, now)).toBe(false);
    expect(lockIsActive({ status: 'Idle', updatedAt: '2026-11-02T00:29:00Z' }, 20, now)).toBe(false);
    expect(lockIsActive({ status: 'Running', updatedAt: '2026-11-02T00:00:00Z' }, 20, now)).toBe(false);
    expect(lockIsActive({ status: 'Running', updatedAt: '2026-11-02T00:25:00Z' }, 20, now)).toBe(true);
  });
});

describe('folder targets', () => {
  it('treats no folder as "leave in the Inbox"', () => {
    expect(resolveFolder(undefined)).toBeUndefined();
    expect(resolveFolder(null)).toBeUndefined();
    expect(resolveFolder([])).toBeUndefined();
  });
  it('builds the Exchange path, leaf name and a case-insensitive key', () => {
    const f = resolveFolder(['Inbox', 'Shopping'])!;
    expect(f.path).toBe('Inbox\\Shopping');
    expect(f.name).toBe('Shopping');
    expect(f.key).toBe(folderKey('inbox\\shopping'));
    expect(f.key).toMatch(/^[0-9a-f]{32}$/);
  });
  it('keeps folder names exactly as Exchange has them', () => {
    expect(resolveFolder([' Receipts '])!.path).toBe(' Receipts ');
  });
  it('rejects malformed folders', () => {
    for (const bad of ['Inbox', [''], ['  '], ['a\\b'], ['tab\there'], [42], Array(11).fill('x'), ['x'.repeat(256)]]) {
      expect(() => resolveFolder(bad), JSON.stringify(bad)).toThrow();
    }
  });
});

describe('notes', () => {
  it('trims, caps and treats blank as no note', () => {
    expect(normaliseNote('  Qantas  ')).toBe('Qantas');
    expect(normaliseNote('   ')).toBeUndefined();
    expect(normaliseNote(undefined)).toBeUndefined();
    expect(normaliseNote(null)).toBeUndefined();
    expect(normaliseNote('x'.repeat(300))).toHaveLength(200);
  });
  it('rejects non-text', () => {
    expect(() => normaliseNote(42)).toThrow();
    expect(() => normaliseNote({})).toThrow();
  });
});

describe('editing an alias', () => {
  const now = new Date('2026-11-02T00:00:00Z');
  const row: AliasRecord = {
    address: 'quiet-otter-07@alias.example.com', domain: 'alias.example.com', status: 'Active',
    createdAt: '2026-10-01T00:00:00.000Z', expiresAt: '2026-12-01T00:00:00.000Z', note: 'Qantas',
    folderPath: 'Inbox\\Travel', folderKey: folderKey('Inbox\\Travel'), ruleStatus: 'Applied',
  };
  const plan = (body: unknown, r: AliasRecord = row) => planAliasEdit(r, body, cfg, now);

  it('changes only the fields sent, and nothing when values are unchanged', () => {
    expect(plan({ note: ' Qantas ' }).changes).toEqual({});
    expect(plan({ note: '' }).changes).toEqual({ note: '' });
    expect(plan({ expiresAt: '2026-12-01T00:00:00Z' }).expiryChanged).toBe(false);
    expect(() => plan({})).toThrow(/Nothing to change/);
    expect(() => plan([])).toThrow();
  });

  it('caps the new expiry at the maximum lifetime counted from creation', () => {
    const p = plan({ expiresAt: '2026-12-24T23:59:59+11:00' });
    expect(p.changes).toEqual({ expiresAt: '2026-12-24T12:59:59.000Z' });
    expect(p.expiryChanged).toBe(true);
    // Created 2026-10-01 with a 90-day cap: no later than 2026-12-30, however late the edit.
    expect(() => plan({ expiresAt: '2027-01-15T00:00:00Z' })).toThrow(/no later than 2026-12-30/);
    expect(plan({ expiresAt: null }).alias.expiresAt).toBe('2026-12-30T00:00:00.000Z');
    expect(planAliasEdit(row, { expiresAt: '' }, { ...cfg, maxAliasLifetimeDays: 0 }, now).changes).toEqual({ expiresAt: '' });
  });

  it('moves the alias between folders and remembers the old one for the worker', () => {
    const p = plan({ folder: ['Inbox', 'Shopping'] });
    expect(p.folderChanged).toBe(true);
    expect(p.previousFolderKey).toBe(row.folderKey);
    expect(p.changes).toMatchObject({ folderPath: 'Inbox\\Shopping', folderKey: folderKey('Inbox\\Shopping'), ruleStatus: 'Pending', ruleError: '' });
    const inbox = plan({ folder: [] });
    expect(inbox.changes).toEqual({ folderPath: '', folderKey: '', ruleStatus: '', ruleError: '' });
    expect(inbox.alias.ruleStatus).toBeUndefined();
    expect(plan({ folder: ['inbox', 'TRAVEL'] }).folderChanged).toBe(false); // same folder, any case
  });

  it('refuses folder moves when rules are disabled, but still allows moving back to the Inbox', () => {
    const off = { ...cfg, allowFolderRules: false };
    expect(() => planAliasEdit(row, { folder: ['Inbox', 'Shopping'] }, off, now)).toThrow(/disabled/);
    expect(planAliasEdit(row, { folder: null }, off, now).folderChanged).toBe(true);
  });

  it('only lets the note change once the alias is no longer live', () => {
    for (const status of ['Removing', 'RemoveFailed', 'Failed'] as const) {
      expect(plan({ note: 'x' }, { ...row, status }).changes).toEqual({ note: 'x' });
      expect(() => plan({ expiresAt: '2026-12-10T00:00:00Z' }, { ...row, status })).toThrow(/only its note/);
      expect(() => plan({ folder: [] }, { ...row, status })).toThrow(/only its note/);
    }
    expect(() => plan({ note: 'x' }, { ...row, status: 'Removed' })).toThrow(/cannot be edited/);
    expect(() => plan({ folder: ['Inbox', 'Shopping'] }, { ...row, status: 'Pending' })).toThrow(/still being set up/);
    expect(plan({ expiresAt: '2026-12-10T00:00:00Z' }, { ...row, status: 'Pending' }).expiryChanged).toBe(true);
  });
});
