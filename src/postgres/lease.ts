import type { Kysely } from 'kysely';
import { withDatabase } from './connectionString.js';
import { dropDatabase } from './databases.js';
import type {
  PostgresKyselyOptions,
  PostgresLease,
  PostgresLeaseFactory,
  PostgresLeaseFactoryConfig,
  PostgresLeaseOptions,
} from './internalTypes.js';
import { openKysely } from './kysely.js';
import { createLeaseName } from './naming.js';
import type { PostgresRun } from './run.js';
import { getPublishedRun } from './run.js';
import { RunClosedError } from './session.js';
import { cloneTemplate, getTemplate } from './template.js';
import type { WorkerSession } from './workerSession.js';
import { getWorkerSession } from './workerSession.js';

/**
 * Leases real Postgres databases, each a copy of one that was migrated once.
 *
 * Unlike a pglite lease, one of these takes any number of connections, and has a
 * connection string to give to code that opens its own. It needs the server
 * `createPostgresGlobalSetup` was pointed at.
 *
 * ```ts
 * export const { createLease } = createPostgresLeaseFactory({ establish, name: 'app' });
 *
 * const lease = createLease();
 * onTestFinished(() => lease.release());
 * await lease.connect();
 * ```
 */
export function createPostgresLeaseFactory(config: PostgresLeaseFactoryConfig): PostgresLeaseFactory {
  function createLease(options: PostgresLeaseOptions = {}): PostgresLease {
    return new Lease(getPublishedRun(), config, options);
  }

  return {
    createLease,
    getLease: async (options) => {
      const lease = createLease(options);

      await lease.connect();

      return lease;
    },
  };
}

/**
 * A class with private fields rather than an object literal, so that printing a
 * lease — in a failed assertion, say — cannot print the credentials it holds.
 */
class Lease implements PostgresLease {
  /** Settles once the database exists or could not be created. Unset until it is asked for. */
  #clone: Promise<void> | undefined;
  readonly #config: PostgresLeaseFactoryConfig;
  #connected = false;
  #connecting: Promise<void> | undefined;
  readonly #name: string;
  readonly #closers: Array<() => void> = [];
  readonly #options: PostgresLeaseOptions;
  #releasing: Promise<void> | undefined;
  readonly #run: PostgresRun;
  readonly #session: WorkerSession;

  constructor(run: PostgresRun, config: PostgresLeaseFactoryConfig, options: PostgresLeaseOptions) {
    this.#config = config;
    this.#name = createLeaseName(run.id);
    this.#options = options;
    this.#run = run;
    this.#session = getWorkerSession(run);
  }

  get connectionString(): string {
    this.#assertConnected();

    return withDatabase(this.#run.connectionString, this.#name);
  }

  async connect(): Promise<void> {
    this.#assertNotReleased();
    this.#connecting ??= this.#connect();

    await this.#connecting;
  }

  getKysely<Schema>({ max, plugins = this.#config.plugins }: PostgresKyselyOptions = {}): Kysely<Schema> {
    const { close, db } = openKysely<Schema>({ connectionString: this.connectionString, max, plugins });

    this.#closers.push(close);

    return db;
  }

  async release(): Promise<void> {
    this.#releasing ??= this.#release();

    await this.#releasing;
  }

  async #connect(): Promise<void> {
    const template = await getTemplate(this.#run, this.#config, this.#options.state);

    // Released while the template was being built, which is not worth stopping:
    // the next lease of the same state needs it.
    this.#assertNotReleased();
    this.#session.hold();
    this.#clone = this.#session.use(async (client) => {
      try {
        await cloneTemplate(client, template, this.#name);
      } catch (error) {
        await dropDatabase(client, this.#name).catch(() => undefined);

        throw error;
      }
    });

    try {
      await this.#clone;
    } catch (error) {
      await this.#session.letGo();

      throw error;
    }

    this.#assertNotReleased();
    this.#connected = true;
  }

  async #release(): Promise<void> {
    this.#connected = false;

    if (!this.#clone) {
      return;
    }

    try {
      await this.#clone;
    } catch {
      // Nothing was created, and `connect` has already reported why.
      return;
    }

    // Only started, never waited for: a test that timed out may still have a
    // query blocked on a lock, and dropping the database is what frees it.
    for (const close of this.#closers) {
      close();
    }

    try {
      await this.#session.use(async (client) => {
        await dropDatabase(client, this.#name);
      });
    } catch (error) {
      // The teardown got here first, and took this database with it.
      if (!(error instanceof RunClosedError)) {
        throw error;
      }
    } finally {
      await this.#session.letGo();
    }
  }

  #assertConnected(): void {
    this.#assertNotReleased();

    if (!this.#connected) {
      throw new Error('This Postgres lease is not connected yet. Await `connect()` first.');
    }
  }

  #assertNotReleased(): void {
    if (this.#releasing) {
      throw new Error('This Postgres lease has been released.');
    }
  }
}
