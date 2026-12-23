import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from 'pg';
import { byCodeUnit } from '../common/sort';

const LOCK_ID = 727_002;

/**
 * Applies prisma/migrations in order and records them in Prisma's own
 * `_prisma_migrations` table, so `prisma migrate dev` and `status` keep working
 * on a developer machine. Production images can then leave out the Prisma CLI
 * and its engine binary, which are large and only needed while developing.
 */
export async function migrate(
  connectionString: string,
  directory = resolve('prisma/migrations'),
  log: (line: string) => void = console.log,
): Promise<string[]> {
  const db = new Client({ connectionString, application_name: 'notification-platform-migrate' });
  await db.connect();
  try {
    // Several pods may start together; the others wait here and then find nothing to do.
    await db.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    await db.query(`CREATE TABLE IF NOT EXISTS _prisma_migrations (
      id VARCHAR(36) PRIMARY KEY, checksum VARCHAR(64) NOT NULL, finished_at TIMESTAMPTZ,
      migration_name VARCHAR(255) NOT NULL, logs TEXT, rolled_back_at TIMESTAMPTZ,
      started_at TIMESTAMPTZ NOT NULL DEFAULT now(), applied_steps_count INTEGER NOT NULL DEFAULT 0)`);
    const { rows } = await db.query<{ migration_name: string; checksum: string; finished_at: Date | null }>(
      'SELECT migration_name, checksum, finished_at FROM _prisma_migrations WHERE rolled_back_at IS NULL',
    );
    const known = new Map(rows.map((r) => [r.migration_name, r]));
    const names = readdirSync(directory)
      .filter((name) => existsSync(join(directory, name, 'migration.sql')))
      .sort(byCodeUnit);

    const applied: string[] = [];
    for (const name of names) {
      const sql = readFileSync(join(directory, name, 'migration.sql'), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const previous = known.get(name);
      if (previous) {
        if (!previous.finished_at)
          throw new Error(`Migration ${name} failed earlier and needs manual repair`);
        if (previous.checksum !== checksum)
          throw new Error(`Migration ${name} was edited after it was applied`);
        continue;
      }
      // PostgreSQL DDL is transactional: a migration applies completely or not at all.
      await db.query('BEGIN');
      try {
        await db.query(sql);
        await db.query(
          `INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, applied_steps_count)
           VALUES ($1, $2, now(), $3, 1)`,
          [randomUUID(), checksum, name],
        );
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK');
        throw new Error(`Migration ${name} failed: ${(error as Error).message}`, { cause: error });
      }
      applied.push(name);
      log(`Applied ${name}`);
    }
    if (applied.length === 0) log('Database is up to date');
    return applied;
  } finally {
    await db.end();
  }
}

if (require.main === module) {
  const url = process.env['DATABASE_URL'];
  if (!url) {
    console.error('DATABASE_URL is not set');
    process.exit(1);
  }
  migrate(url).catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
