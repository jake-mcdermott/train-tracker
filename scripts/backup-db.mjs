// Makes a consistent, single-file copy of the trains database for backups.
// VACUUM INTO is safe while the recorder is writing (a plain copy of a live
// WAL database isn't). Run on the Fly machine:
//   fly ssh console -a jake-trains -C "node /app/scripts/backup-db.mjs"
import { DatabaseSync } from 'node:sqlite';
import { rmSync } from 'node:fs';

const src = process.env.TT_DB ?? '/data/trains.db';
const out = process.argv[2] ?? '/data/backup.db';

rmSync(out, { force: true });
const db = new DatabaseSync(src, { readOnly: true });
db.exec(`VACUUM INTO '${out.replaceAll("'", "''")}'`);
db.close();
console.log(`Wrote ${out}`);
