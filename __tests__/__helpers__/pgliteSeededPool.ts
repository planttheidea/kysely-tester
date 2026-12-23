import { CamelCasePlugin, Kysely, PGliteDialect, sql } from 'kysely';
import type { MigrationState, PglitePoolConfig } from '../../src/pglite/internalTypes.js';
import { wipePglite } from '../../src/pglite/wipe.js';
import type { AnyKysely } from '../../src/types.js';
import { PGlite } from './pgliteDriver.js';

/**
 * Migrations that seed rows of their own, which is what the reset has to put
 * back rather than merely empty.
 */
const STEPS = [
  {
    name: 'createPlugin',
    up: async (db: AnyKysely) => {
      await db.schema
        .createTable('plugin')
        .addColumn('id', 'text', (col) => col.primaryKey())
        .addColumn('id_length', 'integer', (col) => col.generatedAlwaysAs(sql`length(id)`).stored())
        .execute();
      await db.insertInto('plugin').values({ id: 'shape' }).execute();
    },
  },
  {
    name: 'createLicense',
    up: async (db: AnyKysely) => {
      await db.schema
        .createTable('license')
        .addColumn('id', 'serial', (col) => col.primaryKey())
        .addColumn('plugin_id', 'text', (col) => col.notNull().references('plugin.id'))
        .execute();
      // Empty like `license`, and pointing at it, so emptying `license` has to
      // cascade while emptying this one should leave `license` alone.
      await db.schema
        .createTable('note')
        .addColumn('id', 'serial', (col) => col.primaryKey())
        .addColumn('license_id', 'integer', (col) => col.references('license.id'))
        .execute();
    },
  },
  {
    name: 'createSettings',
    up: async (db: AnyKysely) => {
      // `owner` starts empty while a seeded table points at it, so a truncate of
      // the empty tables would cascade straight into the seeded one.
      await db.schema
        .createTable('owner')
        .addColumn('id', 'integer', (col) => col.primaryKey())
        .execute();
      await db.schema
        .createTable('settings')
        .addColumn('id', 'integer', (col) => col.generatedAlwaysAsIdentity().primaryKey())
        .addColumn('confirm_interval_days', 'integer', (col) => col.notNull())
        .addColumn('owner_id', 'integer', (col) => col.references('owner.id'))
        .execute();
      await db.insertInto('settings').values({ confirmIntervalDays: 7 }).execute();
    },
  },
] as const;

export type SeededStep = (typeof STEPS)[number]['name'];

async function establish(db: AnyKysely, state: MigrationState): Promise<void> {
  if (state === null) {
    return;
  }

  for (const step of STEPS) {
    await step.up(db);

    if (step.name === state) {
      return;
    }
  }
}

/** A single instance, so every lease is certain to land on the one before it. */
export const seededPoolConfig: PglitePoolConfig<PGlite> = {
  createInstance: async () => await PGlite.create(),
  createQueryBuilder: (instance) =>
    new Kysely({
      dialect: new PGliteDialect({ pglite: instance }),
      plugins: [new CamelCasePlugin()],
    }),
  establish,
  size: 1,
  wipe: wipePglite,
};
