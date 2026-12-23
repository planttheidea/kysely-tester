import type { Client } from 'pg';
import { assertConnectionString } from './connectionString.js';
import { dropLeftovers, dropRunDatabases } from './databases.js';
import type { PostgresGlobalSetup, PostgresGlobalSetupOptions } from './internalTypes.js';
import { createRunId } from './naming.js';
import type { PostgresRun } from './run.js';
import { publishRun, unpublishRun } from './run.js';
import { closeRun, openOwnerClient } from './session.js';

/** How long a worker that is still busy gets to finish before teardown closes its connection. */
const CLOSE_GRACE = 250;
const RECONNECT_DELAY = 250;
// `DROP DATABASE … WITH (FORCE)` arrived in 13.
const MINIMUM_VERSION = 130_000;

/** The server each run in this process is using, by run id. */
const activeServers = new Map<string, string>();

interface ActiveRun {
  owner: Owner;
  run: PostgresRun;
}

/**
 * Builds the `setup`/`teardown` pair a vitest `globalSetup` module exports, for
 * tests that lease databases from a Postgres server.
 *
 * Starting and stopping the server is the caller's job. When that happens in the
 * same module, call these from its own `setup` and `teardown`:
 *
 * ```ts
 * const postgres = createPostgresGlobalSetup({ connectionString: () => server.url });
 *
 * export async function setup() {
 *   await server.start();
 *   await postgres.setup();
 * }
 *
 * export async function teardown() {
 *   await postgres.teardown();
 *   await server.stop();
 * }
 * ```
 */
export function createPostgresGlobalSetup(options: PostgresGlobalSetupOptions): PostgresGlobalSetup {
  let active: Promise<ActiveRun> | undefined;
  // Vitest hands a root-level global setup to every project that extends it, so
  // the pair can be invoked more than once for one run. The last one out closes.
  let holders = 0;

  return {
    setup: async () => {
      active ??= start(options);

      try {
        await active;
      } catch (error) {
        active = undefined;

        throw error;
      }

      holders += 1;
    },
    teardown: async () => {
      if (holders === 0) {
        return;
      }

      holders -= 1;

      if (holders > 0 || !active) {
        return;
      }

      const { owner, run } = await active;

      active = undefined;
      unpublishRun();
      await stop(owner, run);
    },
  };
}

async function start({
  connectionString: source,
  removeLeftovers = true,
}: PostgresGlobalSetupOptions): Promise<ActiveRun> {
  const connectionString = typeof source === 'function' ? await source() : source;

  assertConnectionString(connectionString);
  assertSameServer(connectionString);

  const run: PostgresRun = { connectionString, id: createRunId() };
  const owner = new Owner(run);
  const client = await owner.getClient();

  try {
    await assertServer(client);

    if (removeLeftovers) {
      reportFailures(await dropLeftovers(client), 'left by an earlier run');
    }
  } catch (error) {
    await owner.close();

    throw error;
  }

  activeServers.set(run.id, connectionString);
  publishRun(run);

  return { owner, run };
}

async function stop(owner: Owner, run: PostgresRun): Promise<void> {
  activeServers.delete(run.id);

  const client = await owner.getClient().catch((error: unknown) => {
    throw new Error(
      "Could not connect to Postgres to drop this run's databases. If your own global setup stops the server, stop it after this teardown.",
      { cause: error },
    );
  });

  try {
    await closeRun(client, run.id, CLOSE_GRACE);

    const errors = await dropRunDatabases(client, run.id);

    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        `Could not drop ${String(errors.length)} of this run's Postgres databases: ${errors.map(getMessage).join(' ')}`,
      );
    }
  } finally {
    await owner.close();
  }
}

/**
 * Workers find their server through one environment variable, so a second one
 * would quietly take the first one's place for every project in the run.
 */
function assertSameServer(connectionString: string): void {
  if ([...activeServers.values()].some((active) => active !== connectionString)) {
    throw new Error('Another Postgres global setup in this vitest run uses a different connection string.');
  }
}

async function assertServer(client: Client): Promise<void> {
  const { rows } = await client.query<{ allowed: boolean; role: string; version: number }>(`
    SELECT
      rolcreatedb OR rolsuper AS allowed,
      rolname AS role,
      current_setting('server_version_num')::int AS version
    FROM pg_catalog.pg_roles WHERE rolname = current_user
  `);
  const [server] = rows;

  if (server && server.version < MINIMUM_VERSION) {
    throw new Error('Leasing Postgres databases needs Postgres 13 or later.');
  }

  if (!server?.allowed) {
    throw new Error(
      `The Postgres role "${String(server?.role)}" needs the CREATEDB privilege to lease databases. Grant it with: ALTER ROLE "${String(server?.role)}" CREATEDB`,
    );
  }
}

/** Another run's leftovers are worth mentioning, but not worth failing this run over. */
function reportFailures(errors: unknown[], origin: string): void {
  for (const error of errors) {
    console.warn(`kysely-tester: could not drop a Postgres database ${origin}: ${getMessage(error)}`);
  }
}

function getMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The connection that says the run is still going.
 *
 * Reopened as soon as it is lost, since without it no worker can join the run
 * and another run is free to clear this one's databases away.
 */
class Owner {
  #client: Promise<Client> | undefined;
  #closing = false;
  readonly #run: PostgresRun;

  constructor(run: PostgresRun) {
    this.#run = run;
  }

  async getClient(): Promise<Client> {
    this.#client ??= this.#open();

    try {
      return await this.#client;
    } catch (error) {
      this.#client = undefined;

      throw error;
    }
  }

  async close(): Promise<void> {
    this.#closing = true;

    const client = await this.#client?.catch(() => undefined);

    await client?.end();
  }

  async #open(): Promise<Client> {
    const client = await openOwnerClient(this.#run);

    client.once('end', () => {
      this.#client = undefined;
      this.#reopen();
    });

    return client;
  }

  #reopen(): void {
    if (this.#closing) {
      return;
    }

    this.getClient().catch(() => {
      setTimeout(() => {
        this.#reopen();
      }, RECONNECT_DELAY).unref();
    });
  }
}
