// In-browser replacement for node:sqlite backed by sql.js (WASM SQLite).

type SqlValue = string | number | null | Uint8Array;

function normalizeParam(v: unknown): SqlValue {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number' || typeof v === 'string') return v;
  if (v instanceof Uint8Array) return v;
  return String(v);
}

function markDirty() {
  (globalThis as any).__KV_DIRTY = true;
}

export class DatabaseSync {
  db: any;

  constructor(_path?: string) {
    const SQL = (globalThis as any).__SQLJS;
    if (!SQL) throw new Error('sql.js is not initialised');
    const saved: Uint8Array | null = (globalThis as any).__KV_LOAD_SAVED?.() ?? null;
    this.db = saved && saved.length ? new SQL.Database(saved) : new SQL.Database();
    (globalThis as any).__KV_SQLDB = this;
  }

  exec(sql: string): unknown {
    const result = this.db.exec(sql);
    markDirty();
    return result;
  }

  prepare(sql: string) {
    const self = this;
    const query = (params: unknown[], mode: 'all' | 'get' | 'run') => {
      if (mode === 'run') {
        if (params.length) self.db.run(sql, params.map(normalizeParam));
        else self.db.run(sql);
        markDirty();
        const changes = self.db.getRowsModified();
        let lastInsertRowid = 0;
        try {
          const r = self.db.exec('SELECT last_insert_rowid() AS id');
          lastInsertRowid = r.length ? r[0].values[0][0] : 0;
        } catch {
          lastInsertRowid = 0;
        }
        return { changes, lastInsertRowid };
      }
      const stmt = self.db.prepare(sql);
      try {
        if (params.length) stmt.bind(params.map(normalizeParam));
        const rows: Record<string, unknown>[] = [];
        while (stmt.step()) {
          rows.push(stmt.getAsObject());
          if (mode === 'get') break;
        }
        return mode === 'get' ? rows[0] : rows;
      } finally {
        stmt.free();
      }
    };
    return {
      all: (...params: unknown[]) => query(params, 'all') as Record<string, unknown>[],
      get: (...params: unknown[]) => query(params, 'get') as Record<string, unknown> | undefined,
      run: (...params: unknown[]) => query(params, 'run') as { changes: number; lastInsertRowid: number },
    };
  }

  close(): void {
    this.db.close();
  }
}

export default { DatabaseSync };
