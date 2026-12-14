import { generateLocalPart, isGeneratedLocalPart, resolveExpiry, validateDomain, validateLocalPart } from './alias';
import { audit, auditStatement } from './audit';
import { Caller } from './auth';
import { AppConfig, Env } from './config';
import { getDestinationRow, refreshVerification } from './destinations';
import { HttpError } from './http';

/** A row of the aliases table. */
export interface AliasRow {
  address: string;
  domain: string;
  user_id: string;
  user_email: string;
  note: string | null;
  tag: string | null;
  status: 'Active' | 'Removed';
  created_at: string;
  expires_at: string | null;
  removed_at: string | null;
  removed_reason: 'user' | 'expiry' | 'admin' | null;
  received_count: number;
  rejected_count: number;
  last_received_at: string | null;
  last_sender_domain: string | null;
}

/** Expired = still Active in the table, but past its expiry, so mail is already refused. */
export type AliasStatus = 'Active' | 'Expired' | 'Removed';

/** An alias as the API returns it. */
export interface Alias {
  address: string;
  domain: string;
  note?: string;
  tag?: string;
  status: AliasStatus;
  createdAt: string;
  expiresAt?: string;
  removedAt?: string;
  removedReason?: string;
  receivedCount: number;
  rejectedCount: number;
  lastReceivedAt?: string;
  lastSenderDomain?: string;
}

export function statusOf(row: Pick<AliasRow, 'status' | 'expires_at'>, now = new Date()): AliasStatus {
  if (row.status === 'Removed') return 'Removed';
  return row.expires_at && Date.parse(row.expires_at) <= now.getTime() ? 'Expired' : 'Active';
}

export function toAlias(row: AliasRow, now = new Date()): Alias {
  return {
    address: row.address,
    domain: row.domain,
    note: row.note ?? undefined,
    tag: row.tag ?? undefined,
    status: statusOf(row, now),
    createdAt: row.created_at,
    expiresAt: row.expires_at ?? undefined,
    removedAt: row.removed_at ?? undefined,
    removedReason: row.removed_reason ?? undefined,
    receivedCount: row.received_count,
    rejectedCount: row.rejected_count,
    lastReceivedAt: row.last_received_at ?? undefined,
    lastSenderDomain: row.last_sender_domain ?? undefined,
  };
}

export async function listAliases(env: Env, userId: string): Promise<Alias[]> {
  const { results } = await env.DB.prepare('SELECT * FROM aliases WHERE user_id = ?1 ORDER BY created_at DESC').bind(userId).all<AliasRow>();
  const now = new Date();
  return results.map((r) => toAlias(r, now));
}

/** Trims and caps a user note; blank means "no note". */
export function normaliseNote(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'string') throw new HttpError(400, 'invalid_note', 'Note must be text.');
  return input.trim().slice(0, 200) || undefined;
}

const TAG = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;

/**
 * Validates a tag, which is sent in the X-Anonymail-Tag header of forwarded mail. Header values
 * must be plain ASCII, so tags are limited to letters, digits, spaces, dots, hyphens and underscores.
 */
export function normaliseTag(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'string') throw new HttpError(400, 'invalid_tag', 'Tag must be text.');
  const tag = input.trim().replace(/\s+/g, ' ');
  if (tag === '') return undefined;
  if (!TAG.test(tag)) throw new HttpError(400, 'invalid_tag', 'Use up to 40 letters, digits, spaces, dots, hyphens or underscores.');
  return tag;
}

export interface CreateRequest { domain?: string; localPart?: string; note?: string; expiresAt?: string; tag?: string }

const CREATE = `
  INSERT INTO aliases (address, domain, user_id, user_email, note, tag, status, created_at, expires_at)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'Active', ?7, ?8
  WHERE (SELECT COUNT(*) FROM aliases WHERE user_id = ?3 AND status = 'Active' AND (expires_at IS NULL OR expires_at > ?7)) < ?9
    AND (SELECT COUNT(*) FROM aliases WHERE user_id = ?3 AND created_at >= ?10) < ?11
    AND (SELECT COUNT(*) FROM aliases WHERE created_at >= ?12) < ?13`;

const isUniqueViolation = (err: unknown) => /UNIQUE constraint failed/i.test(String((err as Error)?.message ?? err));

/** Start of the current UTC day and month, as ISO strings comparable with created_at. */
export function quotaWindows(now: Date): { day: string; month: string } {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  return { day, month };
}

/**
 * Creates an alias. It is live immediately: the email handler forwards to it from now on.
 * Uniqueness (the primary key, which also covers removed aliases) and every quota are enforced
 * by the single INSERT … SELECT … WHERE above. D1 runs a database's statements one at a time, so
 * two concurrent requests can't both take the last slot or the same address.
 */
export async function createAlias(caller: Caller, body: CreateRequest, cfg: AppConfig, env: Env): Promise<Alias> {
  if (!cfg.creationEnabled) throw new HttpError(503, 'creation_suspended', 'New aliases are temporarily unavailable. Existing aliases keep working.');
  const domain = validateDomain(body.domain ?? cfg.aliasDomains[0], cfg);
  // A name matching the generator's pattern is a suggestion the user accepted, which is allowed
  // even when custom names are disabled.
  const requested = body.localPart?.trim().toLowerCase() || undefined;
  if (requested && !isGeneratedLocalPart(requested) && !cfg.allowCustomLocalPart) {
    throw new HttpError(400, 'custom_not_allowed', 'Custom alias names are disabled.');
  }
  const fixed = requested ? validateLocalPart(requested, cfg) : undefined;
  const note = normaliseNote(body.note);
  const tag = normaliseTag(body.tag);
  const expiresAt = resolveExpiry(body.expiresAt, cfg);

  // Mail can only be forwarded to a verified destination, so an alias without one would bounce.
  const destination = await refreshVerification(env, cfg, await getDestinationRow(env, caller.userId));
  if (!destination) throw new HttpError(409, 'no_destination', 'Choose where your alias mail should go first.');
  if (!destination.verified_at) {
    throw new HttpError(409, 'destination_unverified', `Click the verification link Cloudflare sent to ${destination.email} first.`);
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const { day, month } = quotaWindows(now);
  for (let attempt = 0; attempt < (fixed ? 1 : 5); attempt++) {
    const address = `${fixed ?? generateLocalPart()}@${domain}`;
    let changes: number;
    try {
      const res = await env.DB.prepare(CREATE).bind(
        address, domain, caller.userId, caller.email, note ?? null, tag ?? null, nowIso, expiresAt ?? null,
        cfg.maxActiveAliasesPerUser, day, cfg.maxCreationsPerUserPerDay, month, cfg.maxCreationsPerMonth,
      ).run();
      changes = res.meta.changes;
    } catch (err) {
      if (isUniqueViolation(err)) continue; // taken (now or ever): try another generated name
      throw err;
    }
    if (changes === 0) throw await quotaError(env, caller, cfg, nowIso, day, month);
    await audit(env, { actor: caller.email, action: 'alias.created', target: address, outcome: 'ok', detail: tag ? `tag=${tag}` : undefined });
    const row = await env.DB.prepare('SELECT * FROM aliases WHERE address = ?1').bind(address).first<AliasRow>();
    return toAlias(row!, now);
  }
  throw new HttpError(409, 'address_taken', fixed ? 'That address is already in use. Choose another or use a new suggestion.' : 'Could not find a free address. Try again.');
}

/** Works out which limit stopped an insert, for a useful error message. */
async function quotaError(env: Env, caller: Caller, cfg: AppConfig, nowIso: string, day: string, month: string): Promise<HttpError> {
  const counts = await env.DB.prepare(`
    SELECT
      (SELECT COUNT(*) FROM aliases WHERE user_id = ?1 AND status = 'Active' AND (expires_at IS NULL OR expires_at > ?2)) AS active,
      (SELECT COUNT(*) FROM aliases WHERE user_id = ?1 AND created_at >= ?3) AS today,
      (SELECT COUNT(*) FROM aliases WHERE created_at >= ?4) AS month`,
  ).bind(caller.userId, nowIso, day, month).first<{ active: number; today: number; month: number }>();
  if (counts && counts.active >= cfg.maxActiveAliasesPerUser) {
    return new HttpError(429, 'alias_limit', `You can have at most ${cfg.maxActiveAliasesPerUser} active aliases.`);
  }
  if (counts && counts.today >= cfg.maxCreationsPerUserPerDay) {
    return new HttpError(429, 'daily_limit', `You can create ${cfg.maxCreationsPerUserPerDay} aliases per day.`);
  }
  return new HttpError(503, 'monthly_limit', 'The organisation has reached its monthly alias quota.');
}

/** The user's active aliases and today's creations, for the quota line on the page. */
export async function userQuotaUsage(env: Env, userId: string, now = new Date()): Promise<{ active: number; today: number }> {
  const { day } = quotaWindows(now);
  const row = await env.DB.prepare(`
    SELECT
      (SELECT COUNT(*) FROM aliases WHERE user_id = ?1 AND status = 'Active' AND (expires_at IS NULL OR expires_at > ?2)) AS active,
      (SELECT COUNT(*) FROM aliases WHERE user_id = ?1 AND created_at >= ?3) AS today`,
  ).bind(userId, now.toISOString(), day).first<{ active: number; today: number }>();
  return { active: row?.active ?? 0, today: row?.today ?? 0 };
}

/** Proposes a random address that is currently free. Nothing is reserved. */
export async function suggestAddress(env: Env, domainInput: string | undefined, cfg: AppConfig): Promise<{ localPart: string; domain: string; address: string }> {
  const domain = validateDomain(domainInput ?? cfg.aliasDomains[0], cfg);
  for (let attempt = 0; attempt < 5; attempt++) {
    const localPart = generateLocalPart();
    const address = `${localPart}@${domain}`;
    const taken = await env.DB.prepare('SELECT 1 FROM aliases WHERE address = ?1').bind(address).first();
    if (!taken) return { localPart, domain, address };
  }
  throw new HttpError(503, 'no_suggestion', 'Could not find a free address. Try again.');
}

/**
 * Fields of PATCH /aliases/{address}; only the fields present are changed.
 * note and tag: '' or null clears them. expiresAt: ISO instant with offset, '' or null for
 * "never" (or the maximum lifetime, when one is set).
 */
export interface EditRequest { note?: unknown; expiresAt?: unknown; tag?: unknown }

export interface AliasEditPlan {
  /** Columns to set, with null for a cleared value. */
  changes: Partial<Pick<AliasRow, 'note' | 'tag' | 'expires_at'>>;
  row: AliasRow;
}

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/**
 * Validates an edit against the alias's current state (pure, so it is unit-tested directly).
 * The note can change on any alias. The expiry and tag only matter while mail is delivered, so
 * they're fixed once the alias is removed or expired; an expired alias can't be revived.
 */
export function planAliasEdit(row: AliasRow, body: unknown, cfg: AppConfig, now = new Date()): AliasEditPlan {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid_request', 'Send the fields to change.');
  const req = body as EditRequest;
  const wantsNote = has(req, 'note');
  const wantsExpiry = has(req, 'expiresAt');
  const wantsTag = has(req, 'tag');
  if (!wantsNote && !wantsExpiry && !wantsTag) throw new HttpError(400, 'invalid_request', 'Nothing to change.');

  const changes: AliasEditPlan['changes'] = {};
  const next: AliasRow = { ...row };
  const requireLive = () => {
    const status = statusOf(row, now);
    if (status !== 'Active') {
      throw new HttpError(409, 'alias_not_live', `This alias is ${status.toLowerCase()}, so only its note can be changed.`);
    }
  };

  if (wantsNote) {
    const note = normaliseNote(req.note) ?? null;
    if (row.note !== note) { changes.note = note; next.note = note; }
  }
  if (wantsTag) {
    const tag = normaliseTag(req.tag) ?? null;
    if (row.tag !== tag) { requireLive(); changes.tag = tag; next.tag = tag; }
  }
  if (wantsExpiry) {
    if (req.expiresAt !== null && typeof req.expiresAt !== 'string') throw new HttpError(400, 'invalid_expiry', 'expiresAt must be text.');
    // The maximum lifetime counts from creation, so repeated edits can't keep extending an alias.
    const expiresAt = resolveExpiry(req.expiresAt, cfg, now, new Date(row.created_at)) ?? null;
    if (row.expires_at !== expiresAt) { requireLive(); changes.expires_at = expiresAt; next.expires_at = expiresAt; }
  }
  return { changes, row: next };
}

async function getOwnAlias(env: Env, userId: string, address: string): Promise<AliasRow | null> {
  return env.DB.prepare('SELECT * FROM aliases WHERE address = ?1 AND user_id = ?2').bind(address.trim().toLowerCase(), userId).first<AliasRow>();
}

/** Changes an alias's note, expiry and/or tag. Allowed while creation is paused. */
export async function updateAlias(caller: Caller, address: string, body: unknown, cfg: AppConfig, env: Env): Promise<Alias | undefined> {
  const row = await getOwnAlias(env, caller.userId, address);
  if (!row) return undefined;
  const plan = planAliasEdit(row, body, cfg);
  const cols = Object.keys(plan.changes) as (keyof AliasEditPlan['changes'])[];
  if (cols.length === 0) return toAlias(row);

  // Only update while the row is still as it was read (status and expiry), so an edit can't
  // revive an alias that was removed or expired in the meantime.
  // Column names come from the fixed set in AliasEditPlan, never from the request.
  const set = cols.map((c, i) => `${c} = ?${i + 5}`).join(', ');
  const res = await env.DB.prepare(
    `UPDATE aliases SET ${set} WHERE address = ?1 AND user_id = ?2 AND status = ?3 AND expires_at IS ?4`,
  ).bind(row.address, caller.userId, row.status, row.expires_at, ...cols.map((c) => plan.changes[c] ?? null)).run();
  if (res.meta.changes === 0) throw new HttpError(409, 'conflict', 'This alias changed while you were editing it. Reload and try again.');
  await audit(env, { actor: caller.email, action: 'alias.updated', target: row.address, outcome: 'ok', detail: `fields=${cols.join(',')}` });
  return toAlias(plan.row);
}

/** Removes an alias at once; mail to it is rejected from now on. Removing twice is harmless. */
export async function removeAlias(caller: Caller, address: string, env: Env, reason: 'user' | 'admin' = 'user'): Promise<Alias | undefined> {
  const row = await getOwnAlias(env, caller.userId, address);
  if (!row) return undefined;
  if (row.status === 'Removed') return toAlias(row);
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("UPDATE aliases SET status = 'Removed', removed_at = ?3, removed_reason = ?4 WHERE address = ?1 AND user_id = ?2 AND status = 'Active'")
      .bind(row.address, caller.userId, now, reason),
    auditStatement(env, { actor: caller.email, action: 'alias.removed', target: row.address, outcome: 'ok', detail: reason }, now),
  ]);
  return toAlias({ ...row, status: 'Removed', removed_at: now, removed_reason: reason });
}
