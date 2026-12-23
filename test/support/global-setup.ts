import { Client } from 'pg';
import { migrate } from '../../src/cli/migrate';
import { TEST_DATABASE_URL } from './env';

/** Rebuilds the schema through the real migrations, so they are tested on every run. */
export default async function globalSetup(): Promise<void> {
  if (!/test/.test(new URL(TEST_DATABASE_URL).pathname))
    throw new Error('Refusing to reset a database whose name does not contain "test"');
  const db = new Client({ connectionString: TEST_DATABASE_URL });
  await db.connect();
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await db.end();
  await migrate(TEST_DATABASE_URL, undefined, () => undefined);
}
