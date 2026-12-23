import type { Client } from 'pg';
import { getRunId } from './naming.js';
import { getErrorCode, isRunLive } from './session.js';

export async function databaseExists(client: Client, name: string): Promise<boolean> {
  const { rowCount } = await client.query('SELECT 1 FROM pg_catalog.pg_database WHERE datname = $1', [name]);

  return rowCount === 1;
}

/**
 * Drops one of this package's databases, whoever is still connected to it.
 *
 * Refuses any name it would not have generated itself, so no mistake upstream
 * can point it at a database somebody cares about.
 */
export async function dropDatabase(client: Client, name: string): Promise<void> {
  if (getRunId(name) === undefined) {
    throw new Error(`Refusing to drop "${name}", which this package did not create.`);
  }

  try {
    await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } catch (error) {
    if (getErrorCode(error) === '42501') {
      throw new Error(
        `Could not drop "${name}", because the test role may not close another role's connection to it. Close that connection before releasing the lease.`,
        { cause: error },
      );
    }

    throw error;
  }
}

/** Drops every database a run created, and reports the ones that would not go. */
export async function dropRunDatabases(client: Client, runId: string): Promise<unknown[]> {
  const names = await getOwnDatabases(client);

  return await dropAll(
    client,
    names.filter((name) => getRunId(name) === runId),
  );
}

/**
 * Drops what runs killed before their teardown left behind.
 *
 * The names are listed before the locks are read. A run takes its lock before it
 * creates anything, so one that is live now was live when its databases were
 * listed — and a run id is never reused, so one that is not cannot come back.
 */
export async function dropLeftovers(client: Client): Promise<unknown[]> {
  const namesByRun = Map.groupBy(await getOwnDatabases(client), getRunId);
  const errors: unknown[] = [];

  for (const [runId, names] of namesByRun) {
    if (runId !== undefined && !(await isRunLive(client, runId))) {
      errors.push(...(await dropAll(client, names)));
    }
  }

  return errors;
}

/** Lists the databases this package named that the current role is able to drop. */
async function getOwnDatabases(client: Client): Promise<string[]> {
  const { rows } = await client.query<{ datname: string }>(`
    SELECT datname FROM pg_catalog.pg_database
    WHERE starts_with(datname, 'kysely_tester_') AND pg_has_role(datdba, 'MEMBER')
    ORDER BY datname
  `);

  return rows.map((row) => row.datname).filter((name) => getRunId(name) !== undefined);
}

async function dropAll(client: Client, names: string[]): Promise<unknown[]> {
  const errors: unknown[] = [];

  for (const name of names) {
    try {
      await dropDatabase(client, name);
    } catch (error) {
      // Two runs starting together clear the same leftovers, and the slower one
      // finding a database already gone is not a failure.
      if (await databaseExists(client, name)) {
        errors.push(error);
      }
    }
  }

  return errors;
}
