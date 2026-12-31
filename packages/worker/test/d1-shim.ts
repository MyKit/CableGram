/** A minimal D1Database look-alike over node:sqlite, so the real Worker code runs under the test runner. */
import { DatabaseSync } from 'node:sqlite';

export function createD1() {
  const db = new DatabaseSync(':memory:');
  db.exec('pragma foreign_keys = on');
  const norm = (p: unknown[]) => p.map((v) => (v === undefined ? null : v)) as any[];

  class Stmt {
    constructor(public sql: string, public params: unknown[] = []) {}
    bind(...p: unknown[]) {
      return new Stmt(this.sql, p);
    }
    async first() {
      const r = db.prepare(this.sql).get(...norm(this.params));
      return r ? { ...r } : null;
    }
    async all() {
      return { results: db.prepare(this.sql).all(...norm(this.params)).map((r) => ({ ...r })), success: true, meta: {} };
    }
    async run() {
      const i = db.prepare(this.sql).run(...norm(this.params));
      return { success: true, results: [], meta: { last_row_id: Number(i.lastInsertRowid), changes: Number(i.changes) } };
    }
  }
  const d1 = {
    prepare: (sql: string) => new Stmt(sql),
    async batch(stmts: Stmt[]) {
      db.exec('begin');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec('commit');
        return out;
      } catch (e) {
        db.exec('rollback');
        throw e;
      }
    },
    /** test-only escape hatch */
    raw: db,
  };
  return d1 as unknown as D1Database & { raw: DatabaseSync };
}
