import { inspect } from 'node:util';
import { CamelCasePlugin, sql } from 'kysely';
import { Pool } from 'pg';
import { getTable } from '../src/introspection.js';
import type { MigrationState } from '../src/pglite/internalTypes.js';
import type { PostgresLease, PostgresLeaseFactory } from '../src/postgres/internalTypes.js';
import { createPostgresLeaseFactory } from '../src/postgres/lease.js';
import { getPublishedRun } from '../src/postgres/run.js';
import type { AnyKysely } from '../src/types.js';
import type { CounterSchema } from './__helpers__/postgresFixtures.js';
import {
  establishCounters,
  getDatabaseName,
  getDatabaseNames,
  waitFor,
  withClient,
} from './__helpers__/postgresFixtures.js';
import { getServerUrl } from './__helpers__/postgresServer.js';

const counters = createPostgresLeaseFactory({ establish: establishCounters, name: 'counters' });

async function lease(state?: MigrationState, factory: PostgresLeaseFactory = counters): Promise<PostgresLease> {
  const created = factory.createLease({ state });

  onTestFinished(async () => {
    await created.release();
  });
  await created.connect();

  return created;
}

async function exists(database: string): Promise<boolean> {
  return (await getDatabaseNames(`^${database}$`)).length === 1;
}

describe('what a lease starts from', () => {
  test('has every migration applied by default', async () => {
    const db = (await lease()).getKysely<CounterSchema>();

    expect(await getTable(db, 'counter')).toHaveColumns({ id: 'int4', label: 'text', value: 'int4' });
    expect(await getTable(db, 'note')).toBeDefined();
  });

  test('stops at a named step', async () => {
    const db = (await lease('createCounter')).getKysely<CounterSchema>();

    expect(await getTable(db, 'counter')).toBeDefined();
    expect(await getTable(db, 'note')).toBeUndefined();
  });

  test('is empty for `null`', async () => {
    const db = (await lease(null)).getKysely<CounterSchema>();

    expect(await db.introspection.getTables()).toEqual([]);
  });

  test.each(['first', 'second'])('has the seeded rows, on the %s lease', async () => {
    const db = (await lease()).getKysely<CounterSchema>();

    expect(await db.selectFrom('counter').select('label').orderBy('id').execute()).toEqual([
      { label: 'first' },
      { label: 'second' },
    ]);
  });

  test('has the settings a migration put on its database', async () => {
    const factory = createPostgresLeaseFactory({
      establish: async (db) => {
        await sql`CREATE SCHEMA app`.execute(db);
        await sql`
          DO $$ BEGIN
            EXECUTE format('ALTER DATABASE %I SET search_path = app, "Mixed Case", public', current_database());
            EXECUTE format('ALTER DATABASE %I SET app.tenant = %L', current_database(), 'it''s = fine');
          END $$
        `.execute(db);
      },
      name: 'settings',
    });
    const db = (await lease(undefined, factory)).getKysely();
    const { rows } = await sql`
      SELECT current_setting('search_path') AS path, current_setting('app.tenant') AS tenant
    `.execute(db);

    expect(rows).toEqual([{ path: 'app, "Mixed Case", public', tenant: "it's = fine" }]);
  });
});

describe('what a lease leaves behind', () => {
  test('is nothing: no writes, no DDL, no advanced sequence', async () => {
    const first = await lease();
    const before = first.getKysely<CounterSchema>();

    await before
      .insertInto('counter')
      .values({ label: 'third', value: 1 } as never)
      .execute();
    await before.updateTable('counter').set({ label: 'changed' }).where('id', '=', 1).execute();
    await before.deleteFrom('counter').where('id', '=', 2).execute();
    await sql`ALTER TABLE note ADD COLUMN extra int`.execute(before);
    await sql`CREATE VIEW leftover AS SELECT 1 AS one`.execute(before);
    await first.release();

    const after = (await lease()).getKysely<CounterSchema>();

    expect(await after.selectFrom('counter').select(['id', 'label']).orderBy('id').execute()).toEqual([
      { id: 1, label: 'first' },
      { id: 2, label: 'second' },
    ]);
    expect(await getTable(after, 'note')).toHaveColumns({ body: 'text' });
    expect(await getTable(after, 'leftover')).toBeUndefined();
    expect(
      await after
        .insertInto('counter')
        .values({ label: 'next' } as never)
        .returning('id')
        .executeTakeFirst(),
    ).toEqual({ id: 3 });
  });

  test('is invisible to a lease held at the same time', async () => {
    const [left, right] = await Promise.all([lease(), lease()]);

    await left.getKysely<CounterSchema>().deleteFrom('counter').execute();

    expect(await right.getKysely<CounterSchema>().selectFrom('counter').selectAll().execute()).toHaveLength(2);
  });
});

describe('several connections to one lease', () => {
  test('block on each other’s row locks, then carry on', async () => {
    const held = await lease();
    const holder = held.getKysely<CounterSchema>();
    const waiter = held.getKysely<CounterSchema>();
    const order: string[] = [];
    let blocked: Promise<unknown> | undefined;

    await holder.transaction().execute(async (trx) => {
      await trx.updateTable('counter').set({ value: 1 }).where('id', '=', 1).execute();

      blocked = waiter
        .updateTable('counter')
        .set((eb) => ({ value: eb('value', '+', 10) }))
        .where('id', '=', 1)
        .execute()
        .then(() => order.push('waiter'));

      await withClient(async (observer) => {
        await waitFor(async () => {
          const { rows } = await observer.query(`
            SELECT 1 FROM pg_locks JOIN pg_stat_activity USING (pid)
            WHERE NOT granted AND datname = current_database()
          `);

          return rows.length > 0;
        });
      }, held.connectionString);
      order.push('holder');
    });
    await blocked;

    expect(order).toEqual(['holder', 'waiter']);
    expect(await holder.selectFrom('counter').select('value').where('id', '=', 1).executeTakeFirst()).toEqual({
      value: 11,
    });
  });

  test('can come from a pool the code under test opens itself', async () => {
    const { connectionString } = await lease();
    const pool = new Pool({ connectionString });

    // `end` resolves before the server has closed the connection, so releasing
    // the lease can still cut it off, which the pool reports as an error.
    pool.on('error', () => undefined);

    try {
      const { rows } = await pool.query('SELECT count(*)::int AS count FROM counter');

      expect(rows).toEqual([{ count: 2 }]);
    } finally {
      await pool.end();
    }
  });
});

describe('getKysely', () => {
  test('uses the factory’s plugins, unless it is given others', async () => {
    const factory = createPostgresLeaseFactory({
      establish: async (db) => {
        // Only reaches `created_at` if the plugin applies here too.
        await db.schema.createTable('thing').addColumn('createdAt', 'text').execute();
        await db.insertInto('thing').values({ createdAt: 'now' }).execute();
      },
      name: 'plugins',
      plugins: [new CamelCasePlugin()],
    });
    const held = await lease(undefined, factory);

    expect(
      await held
        .getKysely<AnyKysely>()
        .selectFrom('thing' as never)
        .selectAll()
        .execute(),
    ).toEqual([{ createdAt: 'now' }]);
    expect(
      await held
        .getKysely<AnyKysely>({ plugins: [] })
        .selectFrom('thing' as never)
        .selectAll()
        .execute(),
    ).toEqual([{ created_at: 'now' }]);
  });

  test('may be destroyed by the test as well', async () => {
    const held = await lease();
    const db = held.getKysely();

    await sql`SELECT 1`.execute(db);
    await db.destroy();

    await expect(held.release()).resolves.toBeUndefined();
  });
});

describe('building a template', () => {
  test('happens once for many simultaneous first requests', async () => {
    const establish = vi.fn(establishCounters);
    const factory = createPostgresLeaseFactory({ establish, name: 'simultaneous' });

    await Promise.all(Array.from({ length: 12 }, () => lease(undefined, factory)));

    expect(establish).toHaveBeenCalledOnce();
  });

  test('reports what `establish` threw, and tries again next time', async () => {
    const failure = new Error('step 2 is broken');
    const establish = vi.fn(establishCounters).mockImplementationOnce(async (db) => {
      await sql`CREATE TABLE half_built (id int)`.execute(db);

      throw failure;
    });
    const factory = createPostgresLeaseFactory({ establish, name: 'failing' });

    await expect(lease(undefined, factory)).rejects.toBe(failure);

    const db = (await lease(undefined, factory)).getKysely<CounterSchema>();

    expect(await getTable(db, 'half_built')).toBeUndefined();
    expect(await getTable(db, 'counter')).toBeDefined();
    expect(establish).toHaveBeenCalledTimes(2);
  });

  test('fails every request that was waiting on it, with the same error', async () => {
    const failure = new Error('broken');
    const factory = createPostgresLeaseFactory({
      establish: async () => {
        await Promise.reject(failure);
      },
      name: 'failing-together',
    });
    const results = await Promise.allSettled([lease(undefined, factory), lease(undefined, factory)]);

    expect(results).toEqual([
      { reason: failure, status: 'rejected' },
      { reason: failure, status: 'rejected' },
    ]);
  });

  test('copes with an `establish` that leaves connections open', async () => {
    const factory = createPostgresLeaseFactory({
      establish: async (db, state) => {
        await establishCounters(db, state);

        const { rows } = await sql<{ name: string }>`SELECT current_database() AS name`.execute(db);
        const pool = new Pool({ connectionString: getServerUrl().replace(/[^/]*$/, String(rows[0]?.name)) });

        pool.on('error', () => undefined);
        await pool.query('SELECT 1');
      },
      name: 'leaky',
    });

    expect(
      await (await lease(undefined, factory)).getKysely<CounterSchema>().selectFrom('counter').selectAll().execute(),
    ).toHaveLength(2);
  });

  test('keeps factories with different names apart', async () => {
    const other = createPostgresLeaseFactory({
      establish: async (db) => {
        await sql`CREATE TABLE other (id int)`.execute(db);
      },
      name: 'other',
    });
    const db = (await lease(undefined, other)).getKysely();

    expect(await getTable(db, 'other')).toBeDefined();
    expect(await getTable(db, 'counter')).toBeUndefined();
  });
});

describe('release', () => {
  test('drops the database while clients are still connected and mid-query', async () => {
    const held = await lease();
    const database = getDatabaseName(held.connectionString);
    const outsider = new Pool({ connectionString: held.connectionString });

    outsider.on('error', () => undefined);
    await outsider.query('SELECT 1');

    const stuck = sql`SELECT pg_sleep(60)`.execute(held.getKysely()).catch((error: unknown) => error);

    await waitFor(async () =>
      withClient(async (client) => {
        const { rowCount } = await client.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND query LIKE '%pg_sleep%' AND state = 'active'`,
          [database],
        );

        return rowCount === 1;
      }),
    );
    await held.release();

    expect(await exists(database)).toBe(false);
    expect(await stuck).toMatchObject({ code: '57P01' });
    await outsider.end();
  });

  test('can be called twice, or before anything was connected', async () => {
    const held = await lease();

    await Promise.all([held.release(), held.release()]);
    await held.release();

    const unused = counters.createLease();

    await unused.release();
    await expect(unused.connect()).rejects.toThrow('has been released');
  });

  test('drops a clone it was called in the middle of', async () => {
    await lease();

    const pattern = `${getPublishedRun().id}_lease_`;
    const before = await getDatabaseNames(pattern);
    const held = counters.createLease();
    const connecting = held.connect().catch((error: unknown) => error);

    // The template is already known, so a few turns are enough to start the clone.
    await new Promise((resolve) => setImmediate(resolve));
    await held.release();

    expect(await connecting).toMatchObject({ message: 'This Postgres lease has been released.' });
    expect(await getDatabaseNames(pattern)).toEqual(before);
  });

  test('does not wait for a template it no longer needs', async () => {
    const gate = Promise.withResolvers<undefined>();
    const factory = createPostgresLeaseFactory({
      establish: async () => {
        await gate.promise;
      },
      name: 'gated',
    });
    const held = factory.createLease();
    const connecting = held.connect().catch((error: unknown) => error);

    await held.release();
    gate.resolve(undefined);

    expect(await connecting).toMatchObject({ message: 'This Postgres lease has been released.' });
    await expect(lease(undefined, factory)).resolves.toBeDefined();
  });
});

describe('connectionString', () => {
  test('is only there while the lease is', async () => {
    const held = counters.createLease();

    expect(() => held.connectionString).toThrow('not connected yet');
    await held.connect();
    expect(held.connectionString).toMatch(/^postgres/);
    await held.release();
    expect(() => held.connectionString).toThrow('has been released');
  });

  test('is not printed along with the lease or its Kysely instance', async () => {
    const held = await lease();
    const db = held.getKysely();
    const { password } = new URL(getServerUrl());

    await sql`SELECT 1`.execute(db);

    expect(password).not.toBe('');
    // What vitest itself prints in a diff, which is not `inspect`.
    expect(() => {
      expect([held, db]).toBeNull();
    }).toThrow(expect.not.stringContaining(password));
    expect(JSON.stringify(held)).not.toContain(password);
    expect(inspect([held, db], { depth: 20, showHidden: true })).not.toContain(password);
  });
});
