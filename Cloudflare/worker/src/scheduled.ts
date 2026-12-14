import { auditStatement } from './audit';
import { AppConfig, Env } from './config';

/**
 * Daily housekeeping. Mail to an expired alias is already refused by the email handler, so this
 * only records the removal (status, audit row) and prunes the audit log.
 */
export async function runHousekeeping(env: Env, cfg: AppConfig, now = new Date()): Promise<{ expired: number; auditPruned: number }> {
  const nowIso = now.toISOString();
  const { results } = await env.DB.prepare(
    "SELECT address, user_email FROM aliases WHERE status = 'Active' AND expires_at IS NOT NULL AND expires_at <= ?1",
  ).bind(nowIso).all<{ address: string; user_email: string }>();

  // One batch per 50 aliases: each runs as a single transaction.
  for (let i = 0; i < results.length; i += 50) {
    const stmts = results.slice(i, i + 50).flatMap((a) => [
      env.DB.prepare("UPDATE aliases SET status = 'Removed', removed_at = ?2, removed_reason = 'expiry' WHERE address = ?1 AND status = 'Active'")
        .bind(a.address, nowIso),
      auditStatement(env, { actor: 'system', action: 'alias.expired', target: a.address, outcome: 'ok', detail: `owner=${a.user_email}` }, nowIso),
    ]);
    await env.DB.batch(stmts);
  }

  const cutoff = new Date(now.getTime() - cfg.auditRetentionDays * 86_400_000).toISOString();
  const pruned = await env.DB.prepare('DELETE FROM audit WHERE at < ?1').bind(cutoff).run();
  return { expired: results.length, auditPruned: pruned.meta.changes };
}
