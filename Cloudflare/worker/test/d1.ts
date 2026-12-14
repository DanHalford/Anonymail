// A minimal stand-in for Cloudflare D1, on Node's built-in SQLite, so the Worker's SQL
// (quotas, uniqueness, routing lookup, expiry) runs in unit tests against the real migration.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import type { Env } from '../src/config';

// Vite's resolver doesn't know node:sqlite yet, so load it through Node's own require.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
type DatabaseSync = DatabaseSyncType;

type Param = string | number | null;

class Stmt {
  params: Param[] = [];
  constructor(private db: DatabaseSync, readonly sql: string) {}
  bind(...params: unknown[]) {
    const s = new Stmt(this.db, this.sql);
    s.params = params.map((p) => (p === undefined ? null : (p as Param)));
    return s;
  }
  async first<T>() {
    return (this.db.prepare(this.sql).get(...this.params) as T | undefined) ?? null;
  }
  async all<T>() {
    return { results: this.db.prepare(this.sql).all(...this.params) as T[], success: true, meta: {} };
  }
  async run() {
    return { success: true, meta: { changes: Number(this.db.prepare(this.sql).run(...this.params).changes) } };
  }
}

export function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(fileURLToPath(new URL('../migrations/0001_initial.sql', import.meta.url).href), 'utf8'));
  const d1 = {
    prepare: (sql: string) => new Stmt(db, sql),
    async batch(stmts: Stmt[]) {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
  return { db, env: { DB: d1 as unknown as D1Database } as Env };
}
