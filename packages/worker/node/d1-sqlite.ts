/**
 * D1-compatible adapter over SQLite (node:sqlite), so the same Worker code runs on Node for the self-hosted
 * Community Edition and local development. WAL mode, a busy timeout, and serialized transactions for batches.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openD1(file: string) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('pragma journal_mode = wal; pragma synchronous = normal; pragma busy_timeout = 5000; pragma foreign_keys = on;');
  const norm = (p: unknown[]) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v)) as any[];
  const cache = new Map<string, any>();
  const prep = (sql: string) => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); if (cache.size > 500) cache.clear(); cache.set(sql, s); } return s; };
  class Stmt {
    constructor(public sql: string, public params: unknown[] = []) {}
    bind(...p: unknown[]) { return new Stmt(this.sql, p); }
    async first(col?: string) { const r = prep(this.sql).get(...norm(this.params)); if (!r) return null; return col ? (r as any)[col] : { ...r }; }
    async all() { return { results: prep(this.sql).all(...norm(this.params)).map((r: any) => ({ ...r })), success: true, meta: {} }; }
    runSync() { const i = prep(this.sql).run(...norm(this.params)); return { success: true, results: [], meta: { last_row_id: Number(i.lastInsertRowid), changes: Number(i.changes) } }; }
    async run() { return this.runSync(); }
    async raw() { return prep(this.sql).all(...norm(this.params)).map((r: any) => Object.values(r)); }
  }
  return {
    prepare: (sql: string) => new Stmt(sql),
    batch(stmts: Stmt[]) {
      // Fully synchronous between BEGIN and COMMIT: no await, so no other request's statement can run inside this
      // transaction (and be rolled back with it). The database is one connection, so this is all the isolation needed.
      const run = () => {
        db.exec('begin immediate');
        try { const out = stmts.map((s) => s.runSync()); db.exec('commit'); return out; } catch (e) { db.exec('rollback'); throw e; }
      };
      return Promise.resolve().then(run);
    },
    async exec(sql: string) { db.exec(sql); return { count: 1, duration: 0 }; },
    raw: db,
  } as unknown as D1Database & { raw: DatabaseSync };
}
