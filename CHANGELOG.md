# Changelog

## 1.2.1

### Bug fixes

- **pglite pool:** A lease given up while it was still queued now goes back to the pool. Before, a test that timed out
  waiting, or a worker that was killed, could be granted the database later and never return it, which left the pool one
  database short for the rest of the run and could hang every later test.

### Performance

- **pglite pool:** Clearing a released database now truncates only the tables the test wrote to, instead of every table
  the migrations left empty. A reset goes from 36ms to 4ms with 60 tables.
- **pglite pool:** A database handed straight to a waiting lease that wants a different migration state is rebuilt once.
  Before, it was first cleared for the state it was leaving, which after DDL meant replaying the migrations twice.

### Internal

- A unit test run starts only the databases its files need. `dist` is built once per run, and only when a test uses it.
  `TEST_DIST_BUILT=1` skips the build, which lets `release:scripts` and the release hooks build once, before the tests.
- The integration tests pack the package once per run and remove the tarball afterwards.
- The Postgres container the tests start locally no longer waits for disk writes.
- Fixed a flaky Postgres test that could fail a run after every test had passed.

## 1.2.0

### Features

- **Postgres:** Added `createPostgresLeaseFactory` and `createPostgresGlobalSetup`, which lease databases from a real
  Postgres server. Each migration state is built once per run as a template and cloned per test. A lease has a
  connection string and accepts any number of connections, for tests that need two sessions or code that opens its own
  pool. `pg` is a new optional peer dependency. The pglite pool and the sqlite factory are unchanged.

### Internal

- Added a GitHub Actions workflow that runs the suites against Postgres 15, 18 and 19, and both supported pglite
  versions. Locally the tests start a Postgres container, unless `TEST_POSTGRES_URL` is set. `npm run test:postgres-19`
  runs the Postgres tests against 19, and `release:scripts` includes it.

## 1.1.1

### Bug fixes

- **pglite pool:** Fixed a test-isolation leak where rows a test wrote to a table the migrations seeded survived into
  the next lease of the same instance. Before, the reset only checked and truncated tables that `establish` left empty,
  so an insert, update or delete in a seeded table (a catalog row, a settings singleton) leaked to whichever test got
  that instance next. Failures depended on pool scheduling, so they were order-dependent and flaky. The reset now
  fingerprints the seeded tables and, when one has changed, empties every table and restores the seeded rows from a
  snapshot taken after `establish`. This applies to the default state and to named migration states.
- **pglite pool:** Truncating the tables that started empty no longer cascades into a seeded table that holds a foreign
  key to one of them.
- **pglite pool:** Every sequence now returns to its position after `establish`, including sequences no truncated table
  owns, and sequences that `establish` itself advanced.

### Internal

- The test suites now run against both `@electric-sql/pglite` 0.6.x (Postgres 19) and 0.5.x. `npm run test:pglite-0.5`
  runs the legacy pass, and `release:scripts` includes it. The peer range (`>=0.5.0`) already allowed 0.6, so nothing
  published changed.

## 1.1.0 (2026-09-11)

### Features

- **Introspection:** Added `getDomain`, `getDomains`, `getExtension` and `getExtensions` for pglite, along with the
  `DomainMetadata` and `ExtensionMetadata` types.
- **Introspection:** `getTable` and `getTables` are now schema-aware. A name containing a `.` (`app.event`) is matched
  schema-qualified, and a bare name is matched on the table name alone.
- **Matchers:** Added `expect().toHaveColumn(name, dataType?)` for asserting a single column, including its absence with
  `.not`.
- **Matchers:** `extendExpect` now takes `ExtendExpectOptions`. Set `camelCase: false` to compare column names as the
  database spells them instead of camel-casing them first. It defaults to `true`, as before.

## 1.0.1 (2026-09-09)

### Bug fixes

- **sqlite:** `better-sqlite3` is now required the first time a mock sqlite database is built, not when the package is
  imported. A consumer who only uses the pglite pool no longer has to install it, and a missing driver now gives a clear
  error.
- **Types:** The published declarations no longer reference `@electric-sql/pglite`, so leaving either optional driver
  uninstalled typechecks even with `skipLibCheck` off. `PgliteInstance` is now exported, and `PglitePoolConfig` takes
  the instance type as a parameter (`PglitePoolConfig<PGlite>`) to recover the concrete driver types.

## 1.0.0 (2026-09-09)

Initial release: kysely testing infrastructure extracted into a standalone package.

- **pglite pool:** A fixed-size pool of pglite instances, migrated once at startup and leased per test through
  `createPooledPglite`, `connectPooledPglite`, `getPooledPglite` and `resetPooledPglite`. Start it from vitest with
  `createPglitePoolGlobalSetup`. A schema change detector rebuilds instances where a test ran DDL, and `wipePglite`
  strips an instance back to bare. Set `PGLITE_POOL_DEBUG` to get pool logging.
- **sqlite:** `createMockSqliteDatabaseFactory` builds a throwaway in-memory `better-sqlite3` database per call, with
  consumer TypeScript migrations resolved on the fly.
- **Introspection and matchers:** `getTable`, `getTables`, and the `toHaveColumns` matcher, registered through
  `extendExpect` or the `@planttheidea/kysely-tester/setup` entry.
