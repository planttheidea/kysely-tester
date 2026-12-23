import type { Client } from 'pg';
import { loadPg } from './driver.js';
import { getLockKey } from './naming.js';
import type { PostgresRun } from './run.js';

// First halves of the two-part advisory lock keys, chosen to be unlikely to
// meet a lock an application takes for itself.
const RUN_LOCK = 0x6b_79_73_01;
const OWNER_LOCK = 0x6b_79_73_02;
const TEMPLATE_LOCK = 0x6b_79_73_03;

/** Raised to a worker that outlived its run's teardown. */
export class RunClosedError extends Error {
  constructor() {
    super('The Postgres run this worker belongs to has been torn down, so it can no longer lease databases.');
    this.name = 'RunClosedError';
  }
}

/** Opens a plain connection to the server, with no claim on any run. */
export async function openClient(connectionString: string): Promise<Client> {
  const { Client: PgClient } = loadPg();
  const client = new PgClient({ application_name: 'kysely-tester', connectionString, keepAlive: true });

  // A connection lost while idle is reported here and nowhere else, and an
  // unhandled `error` event would take the process down. Whoever uses the client
  // next gets the failure from its query.
  client.on('error', () => undefined);
  await client.connect();

  // A role's own timeouts are meant for its application, and would cut off a
  // wait for a template or drop the lock that marks the run as live. Read from
  // `pg_settings` because not every supported server has all three.
  await client.query(`
    SELECT set_config(name, '0', false) FROM pg_catalog.pg_settings
    WHERE name IN ('idle_session_timeout', 'lock_timeout', 'statement_timeout')
  `);

  return client;
}

/**
 * Opens a connection that marks the run as live for as long as it is held.
 *
 * Holding the lock is what every `CREATE DATABASE` relies on. Postgres finishes
 * one whose client has died, and its backend keeps the lock until it does — so
 * once the lock is free, no more databases can appear under this run's id.
 */
export async function openRunClient(run: PostgresRun): Promise<Client> {
  const client = await openClient(run.connectionString);

  try {
    await client.query('SELECT pg_advisory_lock_shared($1, $2)', [RUN_LOCK, getLockKey(run.id)]);

    // Asked after the lock is held, so a teardown either sees this session or
    // has already let go of the owner's lock.
    if (!(await isLockHeld(client, [OWNER_LOCK], run.id))) {
      throw new RunClosedError();
    }
  } catch (error) {
    await client.end();

    throw error;
  }

  return client;
}

/** Opens the global setup's own connection, without which no worker may join the run. */
export async function openOwnerClient(run: PostgresRun): Promise<Client> {
  const client = await openClient(run.connectionString);

  await client.query('SELECT pg_advisory_lock_shared($1, $3), pg_advisory_lock_shared($2, $3)', [
    RUN_LOCK,
    OWNER_LOCK,
    getLockKey(run.id),
  ]);

  return client;
}

/**
 * Whether any session still belongs to a run.
 *
 * Read out of `pg_locks` rather than tried for: advisory locks are scoped to the
 * database they were taken in, so trying from another one succeeds however many
 * sessions hold it. `pg_locks` lists the whole server.
 */
export async function isRunLive(client: Client, runId: string): Promise<boolean> {
  return await isLockHeld(client, [RUN_LOCK, OWNER_LOCK], runId);
}

async function isLockHeld(client: Client, locks: number[], runId: string): Promise<boolean> {
  const { rows } = await client.query<{ held: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_catalog.pg_locks
       WHERE locktype = 'advisory' AND granted AND objsubid = 2
         AND classid::bigint = ANY ($1::bigint[]) AND objid::bigint = $2
     ) AS held`,
    [locks, getLockKey(runId)],
  );

  return rows[0]?.held === true;
}

/**
 * Ends a run: no session can join it any more, and none is left in it.
 *
 * Vitest tears a global setup down before it stops its workers, so one may still
 * be leasing. Those get a moment to finish, then have their connections closed.
 */
export async function closeRun(client: Client, runId: string, graceMs: number): Promise<void> {
  const key = getLockKey(runId);

  await client.query('SELECT pg_advisory_unlock_shared($1, $2)', [OWNER_LOCK, key]);

  if (await tryRunLock(client, key, graceMs)) {
    return;
  }

  await client.query(
    `SELECT pg_terminate_backend(pid) FROM pg_catalog.pg_locks
     WHERE locktype = 'advisory' AND objsubid = 2
       AND classid::bigint = $1 AND objid::bigint = $2 AND pid <> pg_backend_pid()`,
    [RUN_LOCK, key],
  );
  await client.query('SELECT pg_advisory_lock($1, $2)', [RUN_LOCK, key]);
}

async function tryRunLock(client: Client, key: number, timeoutMs: number): Promise<boolean> {
  await client.query(`SELECT set_config('lock_timeout', $1, false)`, [String(timeoutMs)]);

  try {
    await client.query('SELECT pg_advisory_lock($1, $2)', [RUN_LOCK, key]);

    return true;
  } catch (error) {
    if (getErrorCode(error) === '55P03') {
      return false;
    }

    throw error;
  } finally {
    await client.query(`SELECT set_config('lock_timeout', '0', false)`);
  }
}

/** Waits for the right to build one template. Held until the connection closes. */
export async function lockTemplate(client: Client, template: string): Promise<void> {
  await client.query('SELECT pg_advisory_lock($1, $2)', [TEMPLATE_LOCK, getLockKey(template)]);
}

export function getErrorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined;
}
