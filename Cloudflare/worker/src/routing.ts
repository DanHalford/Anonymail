import { Env } from './config';

/** What the email handler needs to know about the recipient (one D1 query). */
export interface RouteRow {
  address: string;
  status: 'Active' | 'Removed';
  expires_at: string | null;
  tag: string | null;
  destination: string | null;
  verified_at: string | null;
}

export type Route =
  | { kind: 'forward'; address: string; to: string; headers: Record<string, string> }
  | { kind: 'reject'; address?: string; why: 'unknown' | 'removed' | 'expired' | 'no_destination' };

/** Same text for every rejection, so a bounce never reveals whether an address existed. */
export const REJECT_REASON = 'Address does not exist';

/**
 * Lower-cases the envelope recipient and drops a +subaddress, so quiet-otter-07+news@… is
 * looked up as quiet-otter-07@…. Alias names can't contain '+'.
 */
export function normaliseRecipient(rcpt: string): string {
  const addr = rcpt.trim().toLowerCase();
  const at = addr.lastIndexOf('@');
  if (at < 0) return addr;
  const local = addr.slice(0, at);
  const plus = local.indexOf('+');
  return `${plus > 0 ? local.slice(0, plus) : local}@${addr.slice(at + 1)}`;
}

/** Decides what happens to a message for this alias row (pure, so it is unit-tested directly). */
export function decideRoute(row: RouteRow | null, now = new Date()): Route {
  if (!row) return { kind: 'reject', why: 'unknown' };
  const address = row.address;
  if (row.status !== 'Active') return { kind: 'reject', address, why: 'removed' };
  if (row.expires_at && Date.parse(row.expires_at) <= now.getTime()) return { kind: 'reject', address, why: 'expired' };
  if (!row.destination || !row.verified_at) return { kind: 'reject', address, why: 'no_destination' };
  const headers: Record<string, string> = { 'X-Anonymail-Alias': address };
  if (row.tag) headers['X-Anonymail-Tag'] = row.tag;
  return { kind: 'forward', address, to: row.destination, headers };
}

/** Domain of the first address in a From header, for leak spotting; undefined if unparseable. */
export function senderDomain(fromHeader: string | null | undefined): string | undefined {
  if (!fromHeader) return undefined;
  const angle = /<([^>]*)>/.exec(fromHeader);
  const addr = (angle ? angle[1] : fromHeader).trim();
  const at = addr.lastIndexOf('@');
  if (at < 0) return undefined;
  const domain = addr.slice(at + 1).trim().toLowerCase().replace(/[>\s"]+$/, '');
  return /^[a-z0-9.-]{1,253}$/.test(domain) ? domain : undefined;
}

const LOOKUP = `
  SELECT a.address, a.status, a.expires_at, a.tag, d.email AS destination, d.verified_at
  FROM aliases a LEFT JOIN destinations d ON d.user_id = a.user_id
  WHERE a.address = ?1`;

/**
 * The `email` handler, reached through the alias domain's catch-all Email Routing rule.
 * A D1 failure is deliberately not caught: the exception is left to Cloudflare. Whether the sender
 * then sees a temporary or a permanent failure is undocumented, so test it before going live.
 */
export async function handleEmail(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
  const rcpt = normaliseRecipient(message.to);
  const row = await env.DB.prepare(LOOKUP).bind(rcpt).first<RouteRow>();
  const route = decideRoute(row);
  const now = new Date().toISOString();

  if (route.kind === 'forward') {
    await message.forward(route.to, new Headers(route.headers));
    const domain = senderDomain(message.headers.get('from')) ?? senderDomain(message.from) ?? null;
    ctx.waitUntil(env.DB.prepare(
      'UPDATE aliases SET received_count = received_count + 1, last_received_at = ?2, last_sender_domain = ?3 WHERE address = ?1',
    ).bind(route.address, now, domain).run());
    return;
  }

  message.setReject(REJECT_REASON);
  if (route.why === 'no_destination') console.warn(`Alias ${route.address} has no verified destination; mail rejected.`);
  if (route.address) {
    ctx.waitUntil(env.DB.prepare('UPDATE aliases SET rejected_count = rejected_count + 1 WHERE address = ?1').bind(route.address).run());
  }
}
