import { audit } from './audit';
import { Caller } from './auth';
import { AppConfig, emailDomain, Env } from './config';
import { HttpError } from './http';

export interface DestinationRow {
  user_id: string;
  user_email: string;
  email: string;
  cf_id: string;
  verified_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Destination { email: string; verified: boolean; verifiedAt?: string }

export function toDestination(row: DestinationRow | null): Destination | undefined {
  return row ? { email: row.email, verified: !!row.verified_at, verifiedAt: row.verified_at ?? undefined } : undefined;
}

const EMAIL = /^[^\s@<>()",;]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/**
 * Picks the destination address for a request (pure, so it is unit-tested directly). With no
 * address, it's the one the user signed in with, which Access has already proved they own.
 * Any other address must be on a domain in ALLOWED_DESTINATION_DOMAINS, so Anonymail can't be
 * used to relay mail to arbitrary inboxes.
 */
export function chooseDestinationEmail(caller: Caller, requested: unknown, cfg: AppConfig): string {
  if (requested === undefined || requested === null || requested === '') return caller.email;
  if (typeof requested !== 'string') throw new HttpError(400, 'invalid_email', 'email must be text.');
  const email = requested.trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 254) throw new HttpError(400, 'invalid_email', 'That is not a valid email address.');
  if (email === caller.email) return email;
  if (!cfg.allowedDestinationDomains.includes(emailDomain(email))) {
    throw new HttpError(400, 'destination_not_allowed', 'Mail can only be forwarded to your own address or to an allowed domain.');
  }
  return email;
}

export async function getDestinationRow(env: Env, userId: string): Promise<DestinationRow | null> {
  return env.DB.prepare('SELECT * FROM destinations WHERE user_id = ?1').bind(userId).first<DestinationRow>();
}

/** Re-reads an unverified destination's status from Cloudflare and records when it was verified. */
export async function refreshVerification(env: Env, cfg: AppConfig, row: DestinationRow | null): Promise<DestinationRow | null> {
  if (!row || row.verified_at) return row;
  const address = await cf<CfAddress>(env, cfg, 'GET', `/email/routing/addresses/${encodeURIComponent(row.cf_id)}`).catch((err) => {
    console.warn('Could not refresh destination verification', err);
    return undefined;
  });
  if (!address?.verified) return row;
  const now = new Date().toISOString();
  await env.DB.prepare('UPDATE destinations SET verified_at = ?2, updated_at = ?3 WHERE user_id = ?1').bind(row.user_id, address.verified, now).run();
  return { ...row, verified_at: address.verified, updated_at: now };
}

/**
 * Sets the caller's destination: finds the address in the account's Email Routing destination
 * list, or creates it (Cloudflare then emails a verification link), and records it.
 */
export async function setDestination(caller: Caller, body: { email?: unknown } | null, cfg: AppConfig, env: Env): Promise<Destination> {
  const email = chooseDestinationEmail(caller, body?.email, cfg);
  const address = await ensureCfAddress(env, cfg, email);
  const now = new Date().toISOString();
  await env.DB.prepare(`
    INSERT INTO destinations (user_id, user_email, email, cf_id, verified_at, created_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
    ON CONFLICT (user_id) DO UPDATE SET user_email = ?2, email = ?3, cf_id = ?4, verified_at = ?5, updated_at = ?6`,
  ).bind(caller.userId, caller.email, email, address.id, address.verified ?? null, now).run();
  await audit(env, { actor: caller.email, action: 'destination.set', target: email, outcome: address.verified ? 'verified' : 'verification_sent' });
  return { email, verified: !!address.verified, verifiedAt: address.verified ?? undefined };
}

// --- Cloudflare API: Email Routing destination addresses (account-scoped) ---

interface CfAddress { id: string; email: string; verified: string | null; created: string; modified: string }
interface CfEnvelope<T> { success: boolean; errors?: { code: number; message: string }[]; result: T; result_info?: { page: number; per_page: number; total_count: number } }

async function cfEnvelope<T>(env: Env, cfg: AppConfig, method: string, path: string, body?: unknown): Promise<CfEnvelope<T>> {
  if (!env.CF_API_TOKEN) throw new HttpError(503, 'not_configured', 'Anonymail is missing its Cloudflare API token.');
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.cfAccountId)}${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => undefined)) as CfEnvelope<T> | undefined;
  if (!res.ok || !data?.success) {
    const detail = data?.errors?.map((e) => `${e.code} ${e.message}`).join('; ') ?? `HTTP ${res.status}`;
    throw new CfApiError(res.status, detail);
  }
  return data;
}

async function cf<T>(env: Env, cfg: AppConfig, method: string, path: string, body?: unknown): Promise<T> {
  return (await cfEnvelope<T>(env, cfg, method, path, body)).result;
}

export class CfApiError extends Error {
  constructor(public readonly status: number, detail: string) { super(`Cloudflare API: ${detail}`); }
}

async function findCfAddress(env: Env, cfg: AppConfig, email: string): Promise<CfAddress | undefined> {
  // The account allows at most 200 destinations, so this is at most four pages.
  for (let page = 1; page <= 10; page++) {
    const data = await cfEnvelope<CfAddress[]>(env, cfg, 'GET', `/email/routing/addresses?page=${page}&per_page=50`);
    const hit = data.result.find((a) => a.email.toLowerCase() === email);
    if (hit) return hit;
    const info = data.result_info;
    if (!info || page * info.per_page >= info.total_count || data.result.length === 0) return undefined;
  }
  return undefined;
}

async function ensureCfAddress(env: Env, cfg: AppConfig, email: string): Promise<CfAddress> {
  try {
    const existing = await findCfAddress(env, cfg, email);
    if (existing) return existing;
    try {
      return await cf<CfAddress>(env, cfg, 'POST', '/email/routing/addresses', { email });
    } catch (err) {
      // Someone else may have added it between the lookup and the create.
      const raced = await findCfAddress(env, cfg, email);
      if (raced) return raced;
      throw err;
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    console.error('Destination setup failed', err);
    throw new HttpError(502, 'destination_failed', 'Cloudflare could not set up that destination. Try again later.');
  }
}
