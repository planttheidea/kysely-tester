import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CamelCasePlugin, sql } from 'kysely';
import { onTestFinished, vi } from 'vitest';
import { createPglitePool } from '../src/pglite/broker.js';
import {
  createPooledPglite,
  connectPooledPglite,
  POOL_SOCKET_VARIABLE,
  resetPooledPglite,
} from '../src/pglite/client.js';
import type { MigrationState, PglitePool, PglitePoolConfig } from '../src/pglite/internalTypes.js';
import type { AnyKysely } from '../src/types.js';
import type { SeededStep } from './__helpers__/pgliteSeededPool.js';
import { seededPoolConfig } from './__helpers__/pgliteSeededPool.js';

// A pool of its own, of one instance, so each lease is certain to be handed the
// instance the previous test just released — the case the shared pool only hits
// when scheduling happens to line up.
let pool: PglitePool;

beforeAll(async () => {
  // Erased the same way the forked server reads a config module.
  pool = await createPglitePool(seededPoolConfig as unknown as PglitePoolConfig);
  vi.stubEnv(POOL_SOCKET_VARIABLE, pool.socketPath);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await pool.stop();
  await rm(dirname(pool.socketPath), { force: true, recursive: true });
});

async function lease(state?: SeededStep): Promise<AnyKysely> {
  const db = createPooledPglite({ plugins: [new CamelCasePlugin()], state: state as MigrationState });

  onTestFinished(async () => {
    await db.destroy();
  });

  await connectPooledPglite(db);

  return db;
}

/** Leases, runs `use`, and hands the lease back before returning. */
async function withLease(use: (db: AnyKysely) => Promise<void>, state?: SeededStep): Promise<void> {
  const db = createPooledPglite({ plugins: [new CamelCasePlugin()], state: state as MigrationState });

  try {
    await connectPooledPglite(db);
    await use(db);
  } finally {
    await db.destroy();
  }
}

async function getPluginIds(db: AnyKysely): Promise<string[]> {
  const rows = await db.selectFrom('plugin').select('id').orderBy('id').execute();

  return rows.map((row: { id: string }) => row.id);
}

async function getSettings(db: AnyKysely): Promise<unknown[]> {
  return await db.selectFrom('settings').selectAll().orderBy('id').execute();
}

/** Changes whenever a row is rewritten, which is how a restore shows itself. */
async function getPluginVersions(db: AnyKysely): Promise<string[]> {
  const { rows } = await sql<{ xmin: string }>`select xmin::text as xmin from plugin order by id`.execute(db);

  return rows.map((row) => row.xmin);
}

/** Changes whenever a table is truncated. */
async function getFilenode(db: AnyKysely, table: string): Promise<string> {
  const { rows } = await sql<{ filenode: string }>`select pg_relation_filenode(${table})::text as filenode`.execute(db);

  return rows[0]?.filenode ?? '';
}

const SEEDED_SETTINGS = [{ confirmIntervalDays: 7, id: 1, ownerId: null }];

describe('a seeded table written by a released lease', () => {
  test('loses an inserted row, and keeps the seeded ones', async () => {
    await withLease(async (db) => {
      await db.insertInto('plugin').values({ id: 'next' }).execute();
    });

    const db = await lease();

    // The issue's repro: this used to hit `plugin_pkey`.
    await db.insertInto('plugin').values({ id: 'next' }).execute();
    expect(await getPluginIds(db)).toEqual(['next', 'shape']);
  });

  test('gets an updated row back at its original value', async () => {
    await withLease(async (db) => {
      await db.updateTable('settings').set({ confirmIntervalDays: 14 }).execute();
      await db.updateTable('plugin').set({ id: 'renamed' }).execute();
    });

    const db = await lease();

    expect(await getSettings(db)).toEqual(SEEDED_SETTINGS);
    expect(await getPluginIds(db)).toEqual(['shape']);
  });

  test('gets a deleted row back', async () => {
    await withLease(async (db) => {
      await db.deleteFrom('settings').execute();
      await db.deleteFrom('plugin').execute();
    });

    const db = await lease();

    expect(await getSettings(db)).toEqual(SEEDED_SETTINGS);
    expect(await getPluginIds(db)).toEqual(['shape']);
  });

  test('puts its identity sequence back too', async () => {
    await withLease(async (db) => {
      await db.insertInto('settings').values({ confirmIntervalDays: 30 }).execute();
    });

    const db = await lease();
    const inserted = await db.insertInto('settings').values({ confirmIntervalDays: 30 }).returning('id').execute();

    expect(inserted).toEqual([{ id: 2 }]);
  });

  test('is restored alongside a truncatable table that references it', async () => {
    await withLease(async (db) => {
      await db.insertInto('plugin').values({ id: 'next' }).execute();
      await db
        .insertInto('license')
        .values([{ pluginId: 'shape' }, { pluginId: 'next' }])
        .execute();
    });

    const db = await lease();

    expect(await getPluginIds(db)).toEqual(['shape']);
    expect(await db.selectFrom('license').selectAll().execute()).toEqual([]);

    const inserted = await db.insertInto('license').values({ pluginId: 'shape' }).returning('id').execute();

    expect(inserted).toEqual([{ id: 1 }]);
  });

  test('is restored by a reset within the same lease', async () => {
    const db = await lease();
    await db.insertInto('plugin').values({ id: 'next' }).execute();
    await db.updateTable('settings').set({ confirmIntervalDays: 14 }).execute();

    await resetPooledPglite(db);

    expect(await getPluginIds(db)).toEqual(['shape']);
    expect(await getSettings(db)).toEqual(SEEDED_SETTINGS);
  });

  test('is restored for a named migration state too', async () => {
    await withLease(async (db) => {
      await db.insertInto('plugin').values({ id: 'next' }).execute();
    }, 'createPlugin');

    const db = await lease('createPlugin');

    await db.insertInto('plugin').values({ id: 'next' }).execute();
    expect(await getPluginIds(db)).toEqual(['next', 'shape']);
  });
});

describe('a seeded table pointing at a truncatable one', () => {
  test('survives a test that only wrote to the truncatable side', async () => {
    await withLease(async (db) => {
      await db.insertInto('owner').values({ id: 1 }).execute();
    });

    const db = await lease();

    // `TRUNCATE owner CASCADE` alone would take `settings` with it.
    expect(await getSettings(db)).toEqual(SEEDED_SETTINGS);
    expect(await db.selectFrom('owner').selectAll().execute()).toEqual([]);
  });
});

describe('the fast path', () => {
  // Stopped before `settings`, whose reference to the empty `owner` table would
  // send every write through the full restore instead.
  test('clears nothing after a test that wrote nothing', async () => {
    let versions: string[] = [];
    let filenode = '';

    await withLease(async (db) => {
      versions = await getPluginVersions(db);
      filenode = await getFilenode(db, 'license');
    }, 'createLicense');

    const db = await lease('createLicense');

    expect(await getPluginVersions(db)).toEqual(versions);
    expect(await getFilenode(db, 'license')).toEqual(filenode);
  });

  test('leaves the seeded rows alone after a test that wrote only to empty tables', async () => {
    let versions: string[] = [];
    let filenode = '';

    await withLease(async (db) => {
      versions = await getPluginVersions(db);
      filenode = await getFilenode(db, 'license');
      await db.insertInto('license').values({ pluginId: 'shape' }).execute();
    }, 'createLicense');

    const db = await lease('createLicense');

    expect(await getPluginVersions(db)).toEqual(versions);
    expect(await getFilenode(db, 'license')).not.toEqual(filenode);
    expect(await db.selectFrom('license').selectAll().execute()).toEqual([]);
  });

  test('truncates only the tables that were written to', async () => {
    let license = '';
    let note = '';

    await withLease(async (db) => {
      license = await getFilenode(db, 'license');
      note = await getFilenode(db, 'note');
      await db.insertInto('note').values({ licenseId: null }).execute();
    }, 'createLicense');

    const db = await lease('createLicense');

    expect(await getFilenode(db, 'license')).toEqual(license);
    expect(await getFilenode(db, 'note')).not.toEqual(note);
    expect(await db.selectFrom('note').selectAll().execute()).toEqual([]);

    const inserted = await db.insertInto('note').values({ licenseId: null }).returning('id').execute();

    expect(inserted).toEqual([{ id: 1 }]);
  });

  test('puts a sequence back after rows were inserted and deleted again, without a truncate', async () => {
    let filenode = '';

    await withLease(async (db) => {
      filenode = await getFilenode(db, 'license');
      await db.insertInto('license').values({ pluginId: 'shape' }).execute();
      await db.deleteFrom('license').execute();
    }, 'createLicense');

    const db = await lease('createLicense');

    expect(await getFilenode(db, 'license')).toEqual(filenode);

    const inserted = await db.insertInto('license').values({ pluginId: 'shape' }).returning('id').execute();

    expect(inserted).toEqual([{ id: 1 }]);
  });
});

describe('a contended handover to a different state', () => {
  /** Queues a lease behind `holder`, and returns once the pool has it waiting. */
  async function queueLease(holder: AnyKysely, state: SeededStep): Promise<{ db: AnyKysely; ready: Promise<void> }> {
    const db = createPooledPglite({ plugins: [new CamelCasePlugin()], state });
    const ready = connectPooledPglite(db);

    onTestFinished(async () => {
      await db.destroy();
    });

    // The pool shares this event loop, so a few round trips on another socket
    // are what shows it has read the request, without guessing at a delay.
    for (let trip = 0; trip < 5; trip += 1) {
      await sql`select 1`.execute(holder);
    }

    return { db, ready };
  }

  test('establishes once per lease after DDL, in the order the leases were asked for', async () => {
    const establish = vi.spyOn(seededPoolConfig, 'establish');

    onTestFinished(() => {
      establish.mockRestore();
    });

    let holder = await lease('createPlugin');
    const queued = [];

    for (const state of ['createLicense', 'createPlugin', 'createLicense', 'createPlugin'] as const) {
      queued.push({ ...(await queueLease(holder, state)), state });
    }

    establish.mockClear();

    const served: SeededStep[] = [];

    for (const { db, ready, state } of queued) {
      await sql`create table leftover (id integer)`.execute(holder);
      await holder.destroy();
      await ready;

      const { rows } = await sql`
        select to_regclass('leftover') is null as clean, to_regclass('license') is not null as licensed
      `.execute(db);

      expect(rows).toEqual([{ clean: true, licensed: state === 'createLicense' }]);

      served.push(state);
      expect(establish.mock.calls.map(([, established]) => established)).toEqual(served);
      holder = db;
    }
  });

  test('ends the transaction the last lease left aborted', async () => {
    const establish = vi.spyOn(seededPoolConfig, 'establish');

    onTestFinished(() => {
      establish.mockRestore();
    });

    const holder = await lease('createPlugin');
    const { db, ready } = await queueLease(holder, 'createLicense');

    establish.mockClear();
    await sql`begin`.execute(holder);
    await expect(sql`select * from missing`.execute(holder)).rejects.toThrow('missing');
    await holder.destroy();
    await ready;

    expect(await getPluginIds(db)).toEqual(['shape']);
    expect(establish).toHaveBeenCalledTimes(1);
  });
});
