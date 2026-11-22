import { DatabaseSync } from 'node:sqlite';
import type { Alarm } from './alarms.ts';

/** Where alarms are kept between restarts. */
export interface AlarmStore {
  all(): Alarm[];
  put(a: Alarm): void;
  delete(id: string): void;
}

/**
 * Alarms in the same SQLite file as the recorder (its own table), one JSON row
 * each: there are only ever a handful, and they're read back whole at start.
 */
export class SqliteAlarmStore implements AlarmStore {
  private db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS alarms (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL);
    `);
  }
  all(): Alarm[] {
    const rows = this.db.prepare('SELECT data FROM alarms').all() as { data: string }[];
    return rows.flatMap((r) => { try { return [JSON.parse(r.data) as Alarm]; } catch { return []; } });
  }
  put(a: Alarm) {
    this.db.prepare('INSERT INTO alarms (id, data, updated) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated = excluded.updated')
      .run(a.id, JSON.stringify(a), Date.now());
  }
  delete(id: string) { this.db.prepare('DELETE FROM alarms WHERE id = ?').run(id); }
}
