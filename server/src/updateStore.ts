import { DatabaseSync } from 'node:sqlite';
import type { ServiceUpdate } from '@tt/shared';
import type { UpdateStore } from './serviceUpdates.ts';

/** Service updates in the recorder's SQLite file (their own table), one JSON row each. */
export class SqliteUpdateStore implements UpdateStore {
  private db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS service_updates (id TEXT PRIMARY KEY, at INTEGER NOT NULL, data TEXT NOT NULL);
    `);
  }
  all(): ServiceUpdate[] {
    const rows = this.db.prepare('SELECT data FROM service_updates').all() as { data: string }[];
    return rows.flatMap((r) => { try { return [JSON.parse(r.data) as ServiceUpdate]; } catch { return []; } });
  }
  put(u: ServiceUpdate) {
    this.db.prepare('INSERT INTO service_updates (id, at, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET at = excluded.at, data = excluded.data')
      .run(u.id, Date.parse(u.at), JSON.stringify(u));
  }
  prune(olderThanMs: number) { this.db.prepare('DELETE FROM service_updates WHERE at < ?').run(olderThanMs); }
}
