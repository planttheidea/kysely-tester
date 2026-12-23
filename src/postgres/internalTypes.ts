import type { Kysely, KyselyPlugin } from 'kysely';
import type { MigrationState } from '../pglite/internalTypes.js';
import type { AnyKysely } from '../types.js';

export interface PostgresLeaseFactoryConfig {
  /**
   * Brings an empty database to the requested migration state. Runs once per
   * state per run, against the database every lease of that state is cloned from.
   */
  establish: (db: AnyKysely, state: MigrationState) => Promise<void>;
  /**
   * Identifies this migration list among the others in the same run. Two
   * factories that share a name share their databases, so give each list its own.
   */
  name: string;
  /** Plugins for the instance `establish` is given, and the default for `getKysely`. */
  plugins?: KyselyPlugin[];
}

export interface PostgresLeaseOptions {
  /** How far to migrate the leased database. Defaults to the whole migration list. */
  state?: MigrationState;
}

export interface PostgresKyselyOptions {
  /** The most connections this instance opens at once. Defaults to `pg`'s own, which is 10. */
  max?: number;
  /** Used in place of the factory's own plugins. */
  plugins?: KyselyPlugin[];
}

/** One database, held by one test until it is released. */
export interface PostgresLease {
  /**
   * Waits for the database to exist. Calling it again returns the same promise.
   *
   * Kept apart from `createLease` so that `release` can be registered as a
   * teardown first: a test that times out during the wait has abandoned it, and
   * only a teardown that is already registered can give the database back.
   */
  connect: () => Promise<void>;
  /**
   * Where the database is, for code that opens its own connections. Holds the
   * server's credentials. Throws unless the lease is connected.
   */
  readonly connectionString: string;
  /**
   * A Kysely instance with its own `pg` pool on the leased database. Call it
   * again for one that shares nothing with the first. Each is closed by
   * `release`, so there is no need to destroy it.
   */
  getKysely: <Schema>(options?: PostgresKyselyOptions) => Kysely<Schema>;
  /**
   * Drops the database, closing whatever is still connected to it. Safe to call
   * more than once, and before or during `connect`.
   */
  release: () => Promise<void>;
}

export interface PostgresLeaseFactory {
  /** Describes a lease without contacting the server. `connect` is what takes it. */
  createLease: (options?: PostgresLeaseOptions) => PostgresLease;
  /** Creates a lease and connects it, for when nothing needs to happen in between. */
  getLease: (options?: PostgresLeaseOptions) => Promise<PostgresLease>;
}

export interface PostgresGlobalSetupOptions {
  /**
   * A `postgres://` URL for a role with `CREATEDB`, naming any database it can
   * connect to. Every other database is created from there.
   *
   * Pass a function when the URL is only known once a server has started. It is
   * called during `setup`.
   */
  connectionString: string | (() => Promise<string> | string);
  /**
   * Whether `setup` drops the databases of earlier runs that were killed before
   * their teardown. A run that is still going is never touched. Defaults to `true`.
   */
  removeLeftovers?: boolean;
}

export interface PostgresGlobalSetup {
  setup: () => Promise<void>;
  teardown: () => Promise<void>;
}
