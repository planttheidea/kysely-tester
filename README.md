# kysely-tester

Database unit and integration testing infrastructure via `kysely`.

Three ways to give a test a real database:

- **A pooled `pglite` instance** — a live Postgres, migrated once at startup and leased per test. Use it when the thing
  under test is Postgres-specific: views, triggers, `jsonb`, window functions, the migrations themselves.
- **A `better-sqlite3` factory** — a throwaway in-memory database built per call. Use it when the schema is all you need
  and startup cost matters more than dialect fidelity.
- **A database on a Postgres server** — cloned per test from a template that was migrated once, and reached by
  connection string. Use it when a test needs several connections at once, or the code under test opens its own.

### Which one to use

| The test needs                                           | pglite | Postgres | sqlite |
| -------------------------------------------------------- | :----: | :------: | :----: |
| Only tables and queries any SQL database has             |  yes   |   yes    |  yes   |
| Postgres types, views, triggers, or its migrations       |  yes   |   yes    |   no   |
| Two sessions at once: races, row locks, `pg_locks`       |   no   |   yes    |   no   |
| A connection string for code that opens its own pool     |   no   |   yes    |   no   |
| The Postgres version or extensions you run in production |   no   |   yes    |   no   |
| To run with nothing installed but npm packages           |  yes   |    no    |  yes   |

Start with sqlite if the first row is all you need, and with pglite otherwise. Reach for a server when a test needs one
of the rows only it can answer. They can be mixed in one suite, and pglite and Postgres can share an `establish`.

## Installation

```sh
yarn add --dev @planttheidea/kysely-tester
```

`kysely` and `vitest` are peer dependencies. Add whichever driver you use — `@electric-sql/pglite` for the pool,
`better-sqlite3` for the factory, `pg` for a Postgres server — as a dev dependency too; all are optional peers.

## The `pglite` pool

Booting a `pglite` instance and running migrations costs seconds, and doing it per test file costs that many times over.
The pool pays it once: instances start in a separate process, get migrated, and are then handed to tests one at a time.
A test that finishes gets its instance wiped and returned, so the next one to ask finds a freshly migrated schema.

Running the pool outside the vitest process is also what bounds memory. The pool size alone caps how many databases are
resident, which leaves `maxWorkers` free to go back to the default.

### 1. Describe the pool

The config module is loaded by the pool process, which has no test runner in it — so keep this file clear of `vitest`
imports.

```ts
// testing/pool.ts
import { PGlite } from '@electric-sql/pglite';
import type { AnyKysely, MigrationState, PglitePoolConfig } from '@planttheidea/kysely-tester';
import { wipePglite } from '@planttheidea/kysely-tester';
import { CamelCasePlugin, Kysely, PGliteDialect } from 'kysely';
import { migrateTo, migrateToLatest } from '../src/migration/performMigration.js';

async function establish(db: AnyKysely, state: MigrationState): Promise<void> {
  if (state === null) {
    return;
  }

  if (state === undefined) {
    await migrateToLatest(db);

    return;
  }

  await migrateTo(db, state);
}

export const poolConfig: PglitePoolConfig<PGlite> = {
  createInstance: async () => await PGlite.create(),
  createQueryBuilder: (instance) =>
    new Kysely({ dialect: new PGliteDialect({ pglite: instance }), plugins: [new CamelCasePlugin()] }),
  establish,
  size: 2,
  wipe: wipePglite,
};
```

`PglitePoolConfig` takes the instance type as a parameter, and naming your driver there is what gives `createInstance`
and `createQueryBuilder` their concrete types. The reason it is a parameter at all is that nothing shipped in this
package's declarations names `@electric-sql/pglite` — so a consumer who uses only the sqlite factory never has to
install it, even with `skipLibCheck` off.

`establish` is handed a `MigrationState`: a step name to stop after, `null` for a bare instance with no migration
applied, and `undefined` for the whole list.

### 2. Point vitest at it

```ts
// testing/globalSetup.ts
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createPglitePoolGlobalSetup } from '@planttheidea/kysely-tester';

const packageRoot = dirname(createRequire(import.meta.url).resolve('my-package/package.json'));

export const { setup, teardown } = createPglitePoolGlobalSetup({
  configExport: 'poolConfig',
  configPath: join(packageRoot, 'testing', 'pool.ts'),
});
```

The config is named by path rather than imported, for two reasons. Vitest loads a global setup module through Vite's
module runner, which has no `import.meta.resolve`, so a config that anchors paths that way cannot be imported there at
all. And the pool must run the same migrations vitest loads — reading a build of them instead leaves the package that
owns the migrations testing whatever its last build happened to contain. Resolve the path in your own package, as above,
so a missing dependency fails in the setup rather than inside the pool process.

```ts
// vitest.config.ts
export default defineConfig({
  test: {
    globalSetup: ['./testing/globalSetup.ts'],
    setupFiles: ['@planttheidea/kysely-tester/setup'],
  },
});
```

### 3. Lease one per test

```ts
import { connectPooledPglite, createPooledPglite } from '@planttheidea/kysely-tester';
import { CamelCasePlugin } from 'kysely';
import { onTestFinished } from 'vitest';

export async function getTestDatabase(): Promise<Kysely<DB>> {
  const db = createPooledPglite<DB>({ plugins: [new CamelCasePlugin()] });

  // Registered before the wait, not after: a test that times out while its lease
  // is still queued has abandoned this promise, and only an already registered
  // teardown can hand the instance back.
  onTestFinished(async () => {
    await db.destroy();
  });

  await connectPooledPglite(db);

  return db;
}
```

Call it inside the test, never at module scope — a module-scope handle holds an instance for the whole file, including
the stretches where nothing touches a database.

`getPooledPglite` collapses the two steps into one for the cases where the deferred wait does not matter, and
`resetPooledPglite` discards everything the current test wrote without giving up the lease.

#### What a lease starts from

Every lease, and every `resetPooledPglite`, starts at exactly the state `establish` left: the same schema, the same
sequence positions, and the same rows in every table. That includes rows the migrations seeded, such as a catalog entry,
a settings singleton or the migrator's own bookkeeping. A test can insert into, update or delete from a seeded table,
and the next test leased that instance still sees the original rows.

The reset picks the cheapest way to get there:

- **Nothing written:** nothing to do.
- **Only tables that started empty were written:** those tables are truncated.
- **A seeded table was written (or a seeded table references one that started empty):** every table is emptied and the
  seeded rows are written back, all in one transaction.
- **DDL ran:** the instance is wiped and `establish` runs again.

## Postgres databases

For a test that needs a real server: two sessions on one database, or code that takes a connection string and opens its
own `pg` pool. Each migration state is built once per run as a template, and a lease is a clone of it. Releasing the
lease drops the clone, so nothing a test did can reach the next one.

You bring the server — a container, a CI service, a local install — and this package creates databases on it. It needs
Postgres 13 or later and a role with `CREATEDB`. CI covers 15, 18 and 19.

### 1. Point vitest at the server

```ts
// testing/globalSetup.ts
import { createPostgresGlobalSetup } from '@planttheidea/kysely-tester';

export const { setup, teardown } = createPostgresGlobalSetup({
  connectionString: () => process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres',
});
```

Name the module in `globalSetup`, as for the pool. The URL can name any database the role can connect to; that database
itself is never written to.

If your own setup starts the server, pass a function, which is called during `setup`, and wrap the pair:

```ts
const postgres = createPostgresGlobalSetup({ connectionString: () => server.url });

export async function setup() {
  await server.start();
  await postgres.setup();
}

export async function teardown() {
  await postgres.teardown();
  await server.stop();
}
```

### 2. Describe the migrations

```ts
// testing/postgres.ts
import { createPostgresLeaseFactory } from '@planttheidea/kysely-tester';
import { CamelCasePlugin } from 'kysely';
import { onTestFinished } from 'vitest';
import { establish } from './establish.js';

const { createLease } = createPostgresLeaseFactory({
  establish,
  name: 'app',
  plugins: [new CamelCasePlugin()],
});

export async function getTestLease() {
  const lease = createLease();

  // Registered before the wait, so a test that times out during it still releases.
  onTestFinished(() => lease.release());
  await lease.connect();

  return lease;
}
```

`establish` is the same function the pool takes, but here it runs in the test workers, so this is an ordinary module
with no path to resolve. `name` tells migration lists apart: two factories in one run that share a name share their
templates.

`createLease({ state })` takes a `MigrationState` as the pool does, and each state gets its own template. `getLease`
creates and connects in one step.

### 3. Use as many connections as the test needs

```ts
test('a second withdrawal waits for the first', async () => {
  const lease = await getTestLease();
  const first = lease.getKysely<DB>();
  const second = lease.getKysely<DB>();
  let waiting: Promise<unknown> | undefined;

  await first.transaction().execute(async (trx) => {
    await trx.updateTable('account').set({ balance: 50 }).where('id', '=', 1).execute();

    // Blocks on the row lock the open transaction holds.
    waiting = second
      .updateTable('account')
      .set((eb) => ({ balance: eb('balance', '-', 20) }))
      .where('id', '=', 1)
      .execute();

    await vi.waitFor(async () => {
      // Every database on the server shares `pg_locks`, so narrow it to this one.
      const { rows } = await sql`
        SELECT 1 FROM pg_locks JOIN pg_stat_activity USING (pid)
        WHERE NOT granted AND datname = current_database()
      `.execute(first);

      expect(rows).toHaveLength(1);
    });
  });
  await waiting;

  const account = await first.selectFrom('account').select('balance').where('id', '=', 1).executeTakeFirstOrThrow();

  expect(account.balance).toBe(30);
});
```

Each `getKysely` call opens a pool of its own, accepts `plugins` and `max`, and is closed by `release`. For code that
connects by itself, pass it `lease.connectionString`.

### What to know

- **Close the pools your code opens.** `release` drops the database whoever is connected, but a `pg` pool that is cut
  off emits `error`, and Node treats that as an uncaught exception if the pool has no listener for it.
- **Connections.** Each worker uses one connection while it holds a lease and one more while it builds or waits for a
  template, and the global setup holds one. Keep `maxWorkers × (2 + connections your test opens) + 1` below the server's
  `max_connections`, which is 100 by default with 3 of them reserved. A `getKysely` pool opens connections as they are
  needed, up to 10 unless you set `max`.
- **The first lease of each state pays for its migrations**, inside that test's own timeout.
- **Roles belong to the server, not a database**, so a migration that runs `CREATE ROLE` has to accept that it exists.
  `ALTER DATABASE … SET` is copied to each lease; `GRANT … ON DATABASE` and `ALTER ROLE … IN DATABASE` are not.
- **A role other than a superuser cannot close a superuser's connection**, so `release` fails while one is open.
- **Connect directly.** Runs are tracked with session-level advisory locks, which PgBouncer's transaction mode breaks.

### Cleanup

Databases are named `kysely_tester_<run id>_…`, so any number of runs can share a server, and nothing outside that
pattern is ever dropped. The teardown drops everything its run created, including what a crashed worker held.

A run killed before its teardown leaves its databases behind, and the next `setup` drops them. A run holds an advisory
lock for as long as it lasts, so one that is still going is recognized and left alone. Pass `removeLeftovers: false` to
turn this off.

### Cost

Medians of 40 leases taken one at a time, from a synthetic list of 40 migrations, on a machine doing other work. Both
include connecting and one query:

| Per test              | Postgres 18       | Postgres 19       |
| --------------------- | ----------------- | ----------------- |
| Run every migration   | 230 ms, drop 19   | 202 ms, drop 15   |
| Lease from a template | 53 ms, release 22 | 43 ms, release 18 |

The lease does not get slower as migrations are added, except for the size of what they leave behind. Leasing from many
workers at once is slower for each, since they share one server's disk.

## The `sqlite` factory

```ts
import { join } from 'node:path';
import { createMockSqliteDatabaseFactory } from '@planttheidea/kysely-tester';
import { MIGRATION_ORDER } from './order.js';

export const { createMockDatabase, restoreMockDatabase } = createMockSqliteDatabaseFactory({
  migrationOrder: MIGRATION_ORDER,
  migrations: MIGRATION_ORDER.reduce<Record<string, string>>((nameToPath, name) => {
    nameToPath[name] = join(import.meta.dirname, 'steps', `${name}.ts`);

    return nameToPath;
  }, {}),
});
```

Each migration module is imported by path and expected to export `up`. `createMockDatabase` builds a database migrated
to the last step by default, or to a named one via `{ migrationState }`; `restoreMockDatabase` wipes and rebuilds an
existing handle, and `wipeMockDatabase` strips it back to bare.

## Introspection and matchers

`getTable` and `getTables` read table metadata back out of a live database:

```ts
import { getTable, getTables } from '@planttheidea/kysely-tester';

const widget = await getTable(db, 'widget');
const tables = await getTables(db, ['app.event', 'app.attendee']);
```

A name carrying a `.` is matched schema-qualified, a bare one on the table name alone — so a workspace whose tables all
live in `public` never writes the prefix, and one that spreads them across `app` and `neon_auth` can still tell
`app.event` from `neon_auth.event`. `getTables` keys its result by the names it was asked for, so a table that does not
exist is present and `undefined` rather than missing.

`getDomain`, `getDomains`, `getExtension` and `getExtensions` do the same for Postgres domains and installed extensions,
which `db.introspection` does not report at all:

```ts
import { getDomain, getExtension } from '@planttheidea/kysely-tester';

expect(await getDomain(db, 'app.template_status')).toEqual(expect.objectContaining({ underlyingType: 'text' }));
expect(await getExtension(db, 'public.citext')).toBeDefined();
```

### Matchers

Naming `@planttheidea/kysely-tester/setup` in `setupFiles` registers two matchers. `toHaveColumns` compares a table's
columns to their data types, exhaustively unless `expected` is wrapped in `expect.objectContaining`:

```ts
expect(await getTable(db, 'widget')).toHaveColumns({
  id: 'uuid',
  createdAt: 'timestamptz',
  name: 'text',
});
```

`toHaveColumn` asserts one column, optionally with its type. Negate it to assert absence, and pass only the name when
you do — `.not.toHaveColumn(name, type)` reads as "no column of that type", so a same-named column that changed type
would still satisfy it:

```ts
expect(await getTable(db, 'widget')).toHaveColumn('createdAt', 'timestamptz');
expect(await getTable(db, 'widget')).not.toHaveColumn('retiredAt');
```

Call `extendExpect()` yourself instead if you already have a setup file. Both matchers camel-case a column's name before
comparing it, which mirrors a Kysely instance carrying `CamelCasePlugin`. Turn that off for a schema whose columns are
camel-cased in the database itself, or one that mixes the two, where the dialect's own spelling is the only one that
names every column:

```ts
// testing/setup.ts
import { extendExpect } from '@planttheidea/kysely-tester';

extendExpect({ camelCase: false });
```

## Debugging a pool

The pool is silent when it works. To have it name the socket it is serving and the file it is logging to, set
`PGLITE_POOL_DEBUG`:

```sh
PGLITE_POOL_DEBUG=1 yarn test
```

The log file is the pool's own, opened by the pool process rather than inherited, so it survives the run that produced
it — which is the point, since a pool that dies mid-run outlives the vitest process that forked it. Failures to start
are always reported, debugging or not.

## Requirements

Node 22.6 or later. The pool process imports your config module directly, so it relies on Node's built-in type stripping
to read it as TypeScript.

## Development

`npm test` needs a Postgres server. It uses the one `TEST_POSTGRES_URL` names, or starts a `postgres:18` container if
that is not set, which takes Docker. `TEST_POSTGRES_IMAGE` picks another image, and `npm run test:postgres-19` runs the
Postgres tests against 19.

The test runs build `dist` themselves when a test needs it. Set `TEST_DIST_BUILT=1` to skip that, only if you have just
run the build. Run one file with `npm run test:unit -- <name>`: it starts only the databases that file needs.

## License

MIT
