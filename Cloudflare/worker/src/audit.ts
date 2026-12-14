import { Env } from './config';

export interface AuditEntry { actor: string; action: string; target?: string; outcome: string; detail?: string }

export function auditStatement(env: Env, e: AuditEntry, at = new Date().toISOString()): D1PreparedStatement {
  return env.DB.prepare('INSERT INTO audit (at, actor, action, target, outcome, detail) VALUES (?1, ?2, ?3, ?4, ?5, ?6)')
    .bind(at, e.actor, e.action, e.target ?? null, e.outcome, e.detail ?? null);
}

export async function audit(env: Env, e: AuditEntry): Promise<void> {
  await auditStatement(env, e).run();
}
