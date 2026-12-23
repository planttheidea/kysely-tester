import { Kysely, KyselyPlugin, TableMetadata } from 'kysely';

interface ExtendExpectOptions {
    /**
     * Whether a column's name is camel-cased before it is compared, matching a
     * Kysely instance that carries `CamelCasePlugin`. Defaults to `true`.
     *
     * Turn it off for a schema whose columns are camel-cased in the database
     * itself, or one that mixes the two — `neon_auth.project_config` alongside
     * `app.event` — where the dialect's own spelling is the only one that names
     * every column.
     */
    camelCase?: boolean;
}
interface CustomMatchers<Result = unknown> {
    /**
     * Asserts a table has a single named column, optionally of a given data type.
     *
     * Negate with `.not` to assert absence, and pass only the name when you do:
     * `.not.toHaveColumn(name, type)` reads as "no column of that type", so a
     * same-named column that changed type would still satisfy it.
     *
     * ```ts
     * expect(await getTable(db, 'widget')).not.toHaveColumn('retiredAt');
     * ```
     */
    toHaveColumn(name: string, dataType?: string): Result;
    /**
     * Asserts a table's columns against their data types, with types named the
     * way the dialect reports them and column names spelled per the `camelCase`
     * option `extendExpect` was given.
     *
     * Exhaustive by default — every column has to appear. Wrap `expected` in
     * `expect.objectContaining` to assert only some of them. A table that was
     * never created fails saying so, rather than on a missing property.
     *
     * ```ts
     * expect(await getTable(db, 'widget')).toHaveColumns({
     *   id: 'int4',
     *   createdAt: 'timestamptz',
     * });
     * ```
     */
    toHaveColumns(expected: Record<string, string>): Result;
}
declare module 'vitest' {
    interface Matchers<T = any> extends CustomMatchers<T> {
    }
}
/**
 * Registers the package's custom matchers with vitest's `expect`.
 *
 * Call it from a `setupFiles` module, or name `@planttheidea/kysely-tester/setup`
 * there directly and skip writing one — that entry is this call with its
 * defaults.
 */
declare function extendExpect({ camelCase }?: ExtendExpectOptions): void;

type AnyKysely = Kysely<any>;

/**
 * The metadata a dialect reports for one table, or `undefined` when nothing by
 * that name exists.
 *
 * `tableName` is matched schema-qualified when it carries a `.` — `app.event` —
 * and on the table name alone when it does not, so a workspace that only ever
 * uses `public` never has to write the prefix.
 *
 * ```ts
 * expect(await getTable(db, 'widget')).toHaveColumns({ id: 'uuid' });
 * ```
 */
declare function getTable(db: AnyKysely, tableName: string): Promise<TableMetadata | undefined>;
/**
 * The metadata for several tables in one introspection pass, keyed by the names
 * that were asked for — so a name that matched nothing is present and
 * `undefined` rather than absent, and a caller can assert on it directly.
 *
 * Names are matched the way {@link getTable} matches them.
 *
 * ```ts
 * const tables = await getTables(db, ['app.event', 'app.attendee']);
 *
 * expect(tables['app.event']).toHaveColumns({ id: 'uuid' });
 * ```
 */
declare function getTables<const Names extends string[] | readonly string[]>(db: AnyKysely, tableNames: Names): Promise<Record<Names[number], TableMetadata | undefined>>;

/**
 * How far through the migration list a leased instance should be brought:
 * a step name to stop after, `null` for a bare instance with no migration
 * applied, and `undefined` for the whole list.
 */
type MigrationState = string | null | undefined;
/**
 * The whole of a pglite instance this package touches.
 *
 * Deliberately structural rather than `PGlite` itself, so nothing shipped here
 * names `@electric-sql/pglite` in its types. A driver that is an optional peer
 * has to be optional to the typechecker too: a consumer who uses only the sqlite
 * factory and runs with `skipLibCheck` off would otherwise get `TS2307` out of
 * this package's own declarations, for a package they were told they could skip.
 *
 * The pool brokers instances it never has to understand — it hands each one back
 * to `createQueryBuilder`, and asks it only for the bookkeeping queries the reset
 * protocol runs — so the narrow shape costs nothing and a real `PGlite` satisfies
 * it. Name the concrete type as `PglitePoolConfig<PGlite>` to get it back.
 */
interface PgliteInstance {
    query: <Row>(query: string, params?: unknown[], options?: {
        rowMode?: 'array' | 'object';
    }) => Promise<{
        affectedRows?: number;
        rows: Row[];
    }>;
}
interface PglitePoolConfig<Instance extends PgliteInstance = PgliteInstance> {
    /** Builds one pooled pglite instance. Called `size` times while the pool starts. */
    createInstance: () => Promise<Instance>;
    /** Wraps a pooled instance for the establish/wipe hooks, plugins included. */
    createQueryBuilder: (instance: Instance) => AnyKysely;
    /** Brings a bare instance to the requested migration state. */
    establish: (db: AnyKysely, state: MigrationState) => Promise<void>;
    /**
     * How many pglite instances stay live, and so the ceiling on how many tests
     * can hold a database at once. Every other test runs unthrottled.
     */
    size?: number;
    /** Strips an instance back to bare, ready for `establish` to run again. */
    wipe: (db: AnyKysely) => Promise<void>;
}

interface PooledPgliteOptions {
    plugins?: KyselyPlugin[];
    /** How far to migrate the leased instance. Defaults to the whole migration list. */
    state?: MigrationState;
}
/**
 * Builds a database that will take a lease, without waiting for one.
 *
 * Splitting this from the wait is what lets a caller register its teardown
 * before blocking: a test that times out while its lease is still queued has
 * already abandoned the promise, and without a registered `destroy` the lease
 * arrives later with nobody to hand it back — which retires an instance for the
 * rest of the run and times out everything queued behind it.
 */
declare function createPooledPglite<Schema>(options?: PooledPgliteOptions): Kysely<Schema>;
/**
 * Waits for the lease `createPooledPglite` asked for.
 *
 * Taking a connection through Kysely afterwards looks redundant — the lease is
 * already held — but it is what makes `destroy` work. Kysely only marks its
 * driver initialized on the first connection it hands out, and only a driver it
 * considers initialized is one it will destroy. A test that leases a database
 * and never queries it would otherwise hold the instance until its worker
 * process exited, and the run would stall on whichever test asked next.
 */
declare function connectPooledPglite(db: AnyKysely): Promise<void>;
/**
 * Leases one pglite instance from the pool the vitest global setup started,
 * already migrated to the requested state.
 *
 * Boot and migration were paid once at startup rather than once per test, so
 * for the default state this is a socket connect and nothing more.
 */
declare function getPooledPglite<Schema>(options?: PooledPgliteOptions): Promise<Kysely<Schema>>;
/**
 * Throws away everything the current test wrote and hands the same lease back
 * at the state it was leased at.
 */
declare function resetPooledPglite(db: AnyKysely): Promise<void>;

interface PglitePoolGlobalSetupOptions {
    /** Name of the `PglitePoolConfig` export to read out of `configPath`. */
    configExport: string;
    /**
     * Absolute path to the module holding the pglite pool config. Resolve it in the
     * calling package — `createRequire(import.meta.url).resolve(...)` — so a
     * missing dependency fails here rather than inside the pool process.
     */
    configPath: string;
    /** Overrides the config's own `size`, for a package that needs a smaller pool. */
    size?: number;
}
interface PglitePoolGlobalSetup {
    setup: () => Promise<void>;
    teardown: () => Promise<void>;
}
/**
 * Builds the `setup`/`teardown` pair a vitest `globalSetup` module exports.
 *
 * The pool runs in a forked process, and its socket path reaches the workers
 * through the environment — the database package reads it from code that must
 * not import vitest, so `provide`/`inject` is not open to it.
 */
declare function createPglitePoolGlobalSetup(options: PglitePoolGlobalSetupOptions): PglitePoolGlobalSetup;

interface DomainMetadata {
    checkConstraints: string;
    collation: string | null;
    default: string | null;
    name: string;
    notNull: boolean;
    schema: string;
    underlyingType: string;
}
interface ExtensionMetadata {
    name: string;
    schema: string | null;
}
/**
 * The metadata for one Postgres domain, or `undefined` when nothing by that
 * name exists.
 *
 * `domainName` is matched schema-qualified when it carries a `.` —
 * `app.template_status` — and on the domain name alone when it does not.
 *
 * ```ts
 * expect(await getDomain(db, 'app.template_status')).toBeUndefined();
 * ```
 */
declare function getDomain(db: AnyKysely, domainName: string): Promise<DomainMetadata | undefined>;
/**
 * The metadata for several Postgres domains in one query, keyed by the names
 * that were asked for — so a name that matched nothing is present and
 * `undefined` rather than absent.
 */
declare function getDomains<const Names extends string[] | readonly string[]>(db: AnyKysely, domainNames: Names): Promise<Record<Names[number], DomainMetadata | undefined>>;
/**
 * The name and schema of one installed Postgres extension, or `undefined` when
 * it is not installed.
 *
 * `extensionName` is matched schema-qualified when it carries a `.` —
 * `public.citext` — and on the extension name alone when it does not.
 *
 * ```ts
 * expect(await getExtension(db, 'public.citext')).toBeDefined();
 * ```
 */
declare function getExtension(db: AnyKysely, extensionName: string): Promise<ExtensionMetadata | undefined>;
/**
 * The installed Postgres extensions among those asked for, keyed by the names
 * that were asked for — so one that is not installed is present and
 * `undefined` rather than absent.
 */
declare function getExtensions<const Names extends string[] | readonly string[]>(db: AnyKysely, extensionNames: Names): Promise<Record<Names[number], ExtensionMetadata | undefined>>;

/**
 * Strips a pglite instance back to bare, so a pool config's `establish` can run
 * against it as if the instance had just booted.
 *
 * Drops schemas rather than tables because a migration list creates views,
 * triggers, functions and extensions too, and a test that reached the point of
 * needing this wants none of them.
 */
declare function wipePglite(db: AnyKysely): Promise<void>;

interface PostgresLeaseFactoryConfig {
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
interface PostgresLeaseOptions {
    /** How far to migrate the leased database. Defaults to the whole migration list. */
    state?: MigrationState;
}
interface PostgresKyselyOptions {
    /** The most connections this instance opens at once. Defaults to `pg`'s own, which is 10. */
    max?: number;
    /** Used in place of the factory's own plugins. */
    plugins?: KyselyPlugin[];
}
/** One database, held by one test until it is released. */
interface PostgresLease {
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
interface PostgresLeaseFactory {
    /** Describes a lease without contacting the server. `connect` is what takes it. */
    createLease: (options?: PostgresLeaseOptions) => PostgresLease;
    /** Creates a lease and connects it, for when nothing needs to happen in between. */
    getLease: (options?: PostgresLeaseOptions) => Promise<PostgresLease>;
}
interface PostgresGlobalSetupOptions {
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
interface PostgresGlobalSetup {
    setup: () => Promise<void>;
    teardown: () => Promise<void>;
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
declare function createPostgresGlobalSetup(options: PostgresGlobalSetupOptions): PostgresGlobalSetup;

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
declare function createPostgresLeaseFactory(config: PostgresLeaseFactoryConfig): PostgresLeaseFactory;

type Migrations<Config extends FactoryConfig> = Config['migrationOrder'][number] | null;
interface FactoryConfig {
    /** Migration names, in the order they should run. */
    migrationOrder: string[] | readonly string[];
    /**
     * Each migration name mapped to the absolute path of the module that owns it.
     * The module is imported by path and expected to export `up`.
     */
    migrations: Record<string, string>;
    /**
     * Anything the schema assumes but no migration creates — a table another
     * system provisions, a seeded row a foreign key points at. Runs against a
     * bare database before the first migration, whatever state is asked for.
     */
    establishBaseState?: (db: AnyKysely) => Promise<void>;
}
interface Options<MigrationState> {
    /**
     * How far to migrate: a step name to stop after, or `null` for a bare
     * database with no migration applied. Defaults to the last step in
     * `migrationOrder`.
     */
    migrationState?: MigrationState;
}
interface MockSqliteDatabaseFactory<Config extends FactoryConfig> {
    /** An empty in-memory database, with neither base state nor migrations. */
    createBareDatabase: () => AnyKysely;
    /** A new in-memory database, migrated to the requested state. */
    createMockDatabase: (options?: Options<Migrations<Config>>) => Promise<AnyKysely>;
    /** Wipes an existing handle and rebuilds it at the requested state. */
    restoreMockDatabase: (db: AnyKysely, options?: Options<Migrations<Config>>) => Promise<void>;
    /** Strips an existing handle back to bare, dropping everything in it. */
    wipeMockDatabase: (db: AnyKysely) => Promise<void>;
}

/**
 * A set of helpers that build throwaway in-memory sqlite databases from a
 * migration list — each one created per call rather than leased, for the tests
 * where the schema is all that is needed and startup cost matters more than
 * dialect fidelity.
 *
 * ```ts
 * export const { createMockDatabase } = createMockSqliteDatabaseFactory({
 *   migrationOrder: MIGRATION_ORDER,
 *   migrations: { createUserTable: join(import.meta.dirname, 'steps', 'createUserTable.ts') },
 * });
 * ```
 */
declare function createMockSqliteDatabaseFactory<const Config extends FactoryConfig>(config: Config): MockSqliteDatabaseFactory<Config>;

export { connectPooledPglite, createMockSqliteDatabaseFactory, createPglitePoolGlobalSetup, createPooledPglite, createPostgresGlobalSetup, createPostgresLeaseFactory, extendExpect, getDomain, getDomains, getExtension, getExtensions, getPooledPglite, getTable, getTables, resetPooledPglite, wipePglite };
export type { AnyKysely, DomainMetadata, ExtendExpectOptions, ExtensionMetadata, FactoryConfig, MigrationState, MockSqliteDatabaseFactory, Options, PgliteInstance, PglitePoolConfig, PglitePoolGlobalSetup, PglitePoolGlobalSetupOptions, PooledPgliteOptions, PostgresGlobalSetup, PostgresGlobalSetupOptions, PostgresKyselyOptions, PostgresLease, PostgresLeaseFactory, PostgresLeaseFactoryConfig, PostgresLeaseOptions };
