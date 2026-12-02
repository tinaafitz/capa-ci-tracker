import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from '../config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const db = new DatabaseSync(config.dbPath);

// Enable journal mode (NORMAL is safer than WAL for SQLite Node binding edge cases, but NORMAL still enables concurrent reads)
db.exec('PRAGMA journal_mode = NORMAL');
// Robust concurrent access
db.exec('PRAGMA busy_timeout = 10000');  // wait up to 10s instead of failing immediately on lock
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA synchronous = FULL');  // FULL ensures durability, prevents "readonly" errors on concurrent writes
db.exec('PRAGMA cache_size = -64000');
db.exec('PRAGMA temp_store = MEMORY');

// SQLite cannot ALTER a CHECK constraint, so databases created before the
// 'github' source was added still reject source='github'. Rebuild those tables
// once (SQLite's documented 12-step procedure: create new, copy, drop, rename).
// Foreign keys must be off during the swap; child-table FKs keep referencing
// the table by name, so they resolve to the rebuilt table afterwards.
function migrateSourceCheck(table: string): void {
  const row = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table) as { sql: string } | undefined;
  if (!row || row.sql.includes(`'github'`)) return;

  const newSql = row.sql
    .replace(new RegExp(`CREATE TABLE\\s+(IF NOT EXISTS\\s+)?"?${table}"?`), `CREATE TABLE ${table}_new`)
    .replace(`CHECK (source IN ('jenkins', 'prow'))`, `CHECK (source IN ('jenkins', 'prow', 'github'))`);
  if (!newSql.includes(`'github'`)) {
    throw new Error(`[db] could not rewrite source CHECK for table "${table}"`);
  }

  const cols = (db.prepare(`PRAGMA table_info("${table}")`).all() as unknown as ColumnInfo[])
    .map((c) => c.name)
    .join(', ');

  console.log(`[db] migrating ${table}: adding 'github' to source CHECK`);
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN');
    // Views that read this table make ALTER ... RENAME fail while the table is
    // missing. Views hold no data and are recreated from schema.sql right after.
    const views = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'view'`)
      .all() as unknown as { name: string }[];
    for (const v of views) db.exec(`DROP VIEW IF EXISTS "${v.name}"`);
    db.exec(newSql);
    db.exec(`INSERT INTO ${table}_new (${cols}) SELECT ${cols} FROM ${table}`);
    db.exec(`DROP TABLE ${table}`);
    db.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

// Apply schema (idempotent -- uses CREATE TABLE IF NOT EXISTS / CREATE VIEW IF NOT EXISTS)
// Views are only created if they don't exist; they are NOT dropped/recreated on every startup
// to avoid losing data or disrupting concurrent queries.
migrateSourceCheck('builds');
migrateSourceCheck('failure_streaks');

const schemaPath = path.join(__dirname, 'schema.sql');
const schemaSql = fs.readFileSync(schemaPath, 'utf-8');
db.exec(schemaSql);

// Idempotent column additions — SQLite throws if the column already exists,
// so we check PRAGMA table_info first and only ALTER when absent.
interface ColumnInfo { name: string }

function ensureColumn(table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as unknown as ColumnInfo[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE "${table}" ADD COLUMN ${column} ${definition}`);
  }
}

ensureColumn('builds', 'failure_class',  'TEXT');
ensureColumn('builds', 'failure_reason', 'TEXT');
ensureColumn('builds', 'is_infra',       'INTEGER NOT NULL DEFAULT 0');
ensureColumn('builds', 'prow_suites',    'TEXT');
ensureColumn('support_tickets', 'failure_class', 'TEXT');

console.log(`[db] SQLite database opened at ${config.dbPath}`);

export { db };
