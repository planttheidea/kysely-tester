import type { PGlite } from '@electric-sql/pglite';
import { sql } from 'kysely';
import { onTestFinished } from 'vitest';
import { connectPooledPglite, createPooledPglite } from '../src/pglite/client.js';
import { isPgliteLegacy, PGLITE_LEGACY_PACKAGE } from './__helpers__/pgliteVersion.js';

async function getDriverServerVersion(name: string): Promise<string> {
  const driver = (await import(name)) as { PGlite: typeof PGlite };
  const instance = await driver.PGlite.create();

  try {
    const { rows } = await instance.query<{ server_version: string }>('show server_version');

    return rows[0]?.server_version ?? '';
  } finally {
    await instance.close();
  }
}

/**
 * Guards the `test:pglite-0.5` run itself. The pool builds its instances in a
 * forked process that picks its driver from the environment on its own, so a
 * break there would have the legacy run quietly test the current driver twice.
 */
describe('pglite driver selection', () => {
  it('leases instances from the driver this run targets', async () => {
    const db = createPooledPglite();

    onTestFinished(async () => {
      await db.destroy();
    });

    await connectPooledPglite(db);

    const { rows } = await sql<{ server_version: string }>`show server_version`.execute(db);

    expect(rows[0]?.server_version).toBe(
      await getDriverServerVersion(isPgliteLegacy() ? PGLITE_LEGACY_PACKAGE : '@electric-sql/pglite'),
    );
  });

  it('keeps the legacy driver distinguishable from the current one', async () => {
    expect(await getDriverServerVersion(PGLITE_LEGACY_PACKAGE)).not.toBe(
      await getDriverServerVersion('@electric-sql/pglite'),
    );
  });
});
