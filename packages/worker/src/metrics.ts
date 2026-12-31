/** Wraps a D1 binding to count queries and database time per request (for the performance dashboard). */
export interface DbTimer { ms: number; q: number }

export function timedD1(db: D1Database, t: DbTimer): D1Database {
  if ((db as any).__timed) return db;
  const time = async <T>(f: () => Promise<T>): Promise<T> => {
    const s = performance.now();
    try { return await f(); } finally { t.ms += performance.now() - s; t.q++; }
  };
  const wrapStmt = (st: any): any => ({
    __inner: st,
    bind: (...a: unknown[]) => wrapStmt(st.bind(...a)),
    first: (col?: string) => time(() => st.first(col)),
    all: () => time(() => st.all()),
    run: () => time(() => st.run()),
    raw: (o?: unknown) => time(() => st.raw(o)),
  });
  const proxy: any = {
    __timed: true,
    __base: (db as any).__base ?? db,
    prepare: (sql: string) => wrapStmt(db.prepare(sql)),
    batch: (stmts: any[]) => time(() => db.batch(stmts.map((s) => s.__inner ?? s))),
    exec: (sql: string) => time(() => db.exec(sql)),
    dump: () => (db as any).dump?.(),
    withSession: (...a: unknown[]) => (db as any).withSession?.(...a),
    raw: (db as any).raw,
  };
  return proxy as D1Database;
}

/** The share of requests written to request_log. */
export const sampleRate = (env: { METRICS_SAMPLE?: string; ENVIRONMENT?: string }) => { const r = Number(env.METRICS_SAMPLE ?? (env.ENVIRONMENT === 'production' ? 0.1 : 1)); return r > 0 && r <= 1 ? r : 1; };
