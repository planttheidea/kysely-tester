import type { Client } from 'pg';
import type { MigrationState } from '../pglite/internalTypes.js';
import type { AnyKysely } from '../types.js';
import { withDatabase } from './connectionString.js';
import { databaseExists, dropDatabase } from './databases.js';
import type { PostgresLeaseFactoryConfig } from './internalTypes.js';
import { openKysely } from './kysely.js';
import { getTemplateNames } from './naming.js';
import type { PostgresRun } from './run.js';
import { lockTemplate, openRunClient } from './session.js';

export interface Template {
  name: string;
  /** What `ALTER DATABASE … SET` left on the template, which a clone does not inherit. */
  settings: DatabaseSetting[];
}

interface DatabaseSetting {
  name: string;
  value: string;
}

const templates = new Map<string, Promise<Template>>();

/**
 * Finds the template for a state, building it if this is the first request.
 *
 * Remembered per worker, so only its first lease of each state asks the server.
 * A failure is forgotten straight away, so that the next request tries again.
 */
export async function getTemplate(
  run: PostgresRun,
  config: PostgresLeaseFactoryConfig,
  state: MigrationState,
): Promise<Template> {
  const { building, template } = getTemplateNames(run.id, config.name, state);
  const known = templates.get(template);

  if (known) {
    return await known;
  }

  const pending = findOrBuild(run, config, state, building, template);

  templates.set(template, pending);

  try {
    return await pending;
  } catch (error) {
    templates.delete(template);

    throw error;
  }
}

async function findOrBuild(
  run: PostgresRun,
  config: PostgresLeaseFactoryConfig,
  state: MigrationState,
  building: string,
  template: string,
): Promise<Template> {
  // A connection of its own, because waiting on another worker's build would
  // block everything else this worker sends down the shared one — including the
  // build that other worker might be waiting for in turn.
  const client = await openRunClient(run);

  try {
    if (!(await databaseExists(client, template))) {
      await lockTemplate(client, template);

      // Asked again now that whoever held the lock is done.
      if (!(await databaseExists(client, template))) {
        await build(
          client,
          run,
          building,
          template,
          async (db) => {
            await config.establish(db, state);
          },
          config.plugins,
        );
      }
    }

    return { name: template, settings: await getSettings(client, template) };
  } finally {
    await client.end();
  }
}

/**
 * Builds under a temporary name, and takes the real one only when finished.
 *
 * A rename is atomic, so a template that can be found is a template that is
 * complete — whether `establish` threw, the worker died, or the server did.
 */
async function build(
  client: Client,
  run: PostgresRun,
  building: string,
  template: string,
  establish: (db: AnyKysely) => Promise<void>,
  plugins: PostgresLeaseFactoryConfig['plugins'],
): Promise<void> {
  // Left by a worker that died partway through.
  await dropDatabase(client, building);
  await client.query(`CREATE DATABASE "${building}"`);

  try {
    const { close, db } = openKysely<unknown>({
      connectionString: withDatabase(run.connectionString, building),
      plugins,
    });

    try {
      await establish(db);
    } finally {
      close();
    }

    // Postgres will not clone a database with other sessions in it. Closing it to
    // new ones first is what guarantees that none can turn up later.
    await client.query(`ALTER DATABASE "${building}" WITH ALLOW_CONNECTIONS false`);
    await client.query('SELECT pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE datname = $1', [
      building,
    ]);
    await client.query(`ALTER DATABASE "${building}" RENAME TO "${template}"`);
  } catch (error) {
    // The failure worth reporting is the one above. If this fails as well, the
    // next build or the teardown drops the database instead.
    await dropDatabase(client, building).catch(() => undefined);

    throw error;
  }
}

async function getSettings(client: Client, template: string): Promise<DatabaseSetting[]> {
  const { rows } = await client.query<{ setting: string }>(
    `SELECT unnest(setconfig) AS setting
     FROM pg_catalog.pg_db_role_setting
     JOIN pg_catalog.pg_database ON pg_database.oid = setdatabase
     WHERE datname = $1 AND setrole = 0`,
    [template],
  );

  return rows.map(({ setting }) => {
    const separator = setting.indexOf('=');

    return { name: setting.slice(0, separator), value: setting.slice(separator + 1) };
  });
}

/** Creates a database as an exact copy of a template. */
export async function cloneTemplate(client: Client, template: Template, name: string): Promise<void> {
  await client.query(`CREATE DATABASE "${name}" TEMPLATE "${template.name}"`);

  for (const setting of template.settings) {
    await copySetting(client, name, setting);
  }
}

/**
 * Applies one setting to a database by way of the session's own value.
 *
 * `FROM CURRENT` is what keeps a list such as `search_path` a list. Written out
 * as a literal it would come back as one quoted name.
 */
async function copySetting(client: Client, database: string, { name, value }: DatabaseSetting): Promise<void> {
  const identifier = name
    .split('.')
    .map((part) => client.escapeIdentifier(part))
    .join('.');

  await client.query('BEGIN');

  try {
    await client.query('SELECT set_config($1, $2, true)', [name, value]);
    await client.query(`ALTER DATABASE "${database}" SET ${identifier} FROM CURRENT`);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');

    throw error;
  }
}
