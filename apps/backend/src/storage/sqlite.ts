import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync, backup } from 'node:sqlite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface SqliteDatabaseHandle {
  db: DatabaseSync;
  dbPath: string;
  ping(): { ok: boolean; latencyMs: number; detail?: string };
  backupTo(destinationPath: string): Promise<void>;
  close(): void;
}

/**
 * Resolves the migrations directory both in TypeScript source (`src/storage/migrations`)
 * and compiled output (`dist/storage/migrations`, falling back to `src/storage/migrations`).
 */
function resolveMigrationsDir(): string {
  const candidates = [
    path.join(__dirname, 'migrations'),
    path.resolve(__dirname, '../../src/storage/migrations'),
    path.resolve(process.cwd(), 'src/storage/migrations'),
    path.resolve(process.cwd(), 'apps/backend/src/storage/migrations'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      return dir;
    }
  }
  throw new Error(`SQLite migrations directory not found. Checked: ${candidates.join(', ')}`);
}

export function openSqliteDatabase(dbPath: string): SqliteDatabaseHandle {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  // Required durable WAL pragmas
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  runMigrations(db);

  return {
    db,
    dbPath,
    ping() {
      const start = performance.now();
      try {
        const row = db.prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
        const latencyMs = Math.round((performance.now() - start) * 100) / 100;
        return {
          ok: row?.ok === 1,
          latencyMs,
          detail: dbPath === ':memory:' ? 'sqlite:memory' : 'sqlite:wal',
        };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Math.round((performance.now() - start) * 100) / 100,
          detail: err instanceof Error ? err.message : 'SQLite ping failed',
        };
      }
    },
    async backupTo(destinationPath: string) {
      const resolvedDest = path.resolve(destinationPath);
      fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
      await backup(db, resolvedDest);
    },
    close() {
      db.close();
    },
  };
}

export function runMigrations(db: DatabaseSync): string[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = db
    .prepare('SELECT version FROM schema_migrations')
    .all() as Array<{ version: string }>;
  const applied = new Set(appliedRows.map((r) => r.version));

  const migrationsDir = resolveMigrationsDir();
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  const newlyApplied: string[] = [];

  for (const file of files) {
    if (applied.has(file)) {
      continue;
    }
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
        file,
        new Date().toISOString(),
      );
      db.exec('COMMIT');
      newlyApplied.push(file);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  return newlyApplied;
}
