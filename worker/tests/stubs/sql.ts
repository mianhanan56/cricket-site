import { DatabaseSync } from 'node:sqlite';

// A Durable Object's `storage.sql`, over an in-memory SQLite.
export class Sql {
  db = new DatabaseSync(':memory:');
  exec(query: string, ...bindings: unknown[]) {
    if (!bindings.length && query.trim().split(';').filter((s) => s.trim()).length > 1) {
      this.db.exec(query);
      return this.cursor([], 0);
    }
    const st = this.db.prepare(query);
    if (/^\s*(SELECT|WITH)/i.test(query)) return this.cursor(st.all(...(bindings as never[])) as never[], 0);
    return this.cursor([], Number(st.run(...(bindings as never[])).changes));
  }
  private cursor(rows: Record<string, unknown>[], rowsWritten: number) {
    return {
      toArray: () => rows.map((r) => ({ ...r })),
      one: () => {
        if (!rows.length) throw new Error('no rows');
        return { ...rows[0] };
      },
      rowsRead: rows.length,
      rowsWritten,
      // Like the real cursor, rows can be iterated one at a time.
      [Symbol.iterator]: () => rows.map((r) => ({ ...r }))[Symbol.iterator](),
    };
  }
}
