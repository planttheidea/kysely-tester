import { mkdtemp, rm } from 'node:fs/promises';
import type { Server, Socket } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AnyKysely } from '../types.js';
import type { MigrationState, PgliteInstance, PglitePool, PglitePoolConfig } from './internalTypes.js';
import type { PoolLog } from './log.js';
import { createPoolLog, NO_POOL_LOG } from './log.js';
import type { PoolRequest, PoolResponse } from './protocol.js';
import { createFrameReader, getSerializedError, sendFrame } from './protocol.js';
import { createSchemaChangeDetector, getSchemaChangeStatus } from './schemaChange.js';

const DEFAULT_SIZE = 2;
// Table names arrive already quoted, so anything a name could legally contain
// is a bad delimiter. This one cannot appear in an identifier at all.
const SEPARATOR = '\u0001';

const TABLE_QUERY = `
  SELECT table_schema, table_name FROM information_schema.tables
  WHERE table_type = 'BASE TABLE'
    AND table_schema NOT IN ('pg_catalog', 'information_schema')
  ORDER BY table_schema, table_name
`;

// Finds every foreign key that points from one table at another, with both ends
// quoted the same way `TABLE_QUERY`'s results are.
const FOREIGN_KEY_QUERY = `
  SELECT
    '"' || referencing_namespace.nspname || '"."' || referencing.relname || '"' AS referencing,
    '"' || referenced_namespace.nspname || '"."' || referenced.relname || '"' AS referenced
  FROM pg_catalog.pg_constraint constraint_
  JOIN pg_catalog.pg_class referencing ON referencing.oid = constraint_.conrelid
  JOIN pg_catalog.pg_namespace referencing_namespace ON referencing_namespace.oid = referencing.relnamespace
  JOIN pg_catalog.pg_class referenced ON referenced.oid = constraint_.confrelid
  JOIN pg_catalog.pg_namespace referenced_namespace ON referenced_namespace.oid = referenced.relnamespace
  WHERE constraint_.contype = 'f'
`;

// Generated columns are left out because Postgres refuses a value for them, and
// computes the same one again from the columns that are restored.
const INSERTABLE_COLUMN_QUERY = `
  SELECT quote_ident(attname) AS name FROM pg_catalog.pg_attribute
  WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = ''
  ORDER BY attnum
`;

// `start_value` stands in for a sequence nothing has drawn from yet, which
// `pg_sequences` reports as a null `last_value`.
const SEQUENCE_QUERY = `
  SELECT
    format('%I.%I', schemaname, sequencename) AS name,
    coalesce(last_value, start_value)::text AS value,
    last_value IS NOT NULL AS called
  FROM pg_catalog.pg_sequences
  ORDER BY schemaname, sequencename
`;

const SEQUENCE_RESTORE_QUERY = `
  SELECT setval(name::regclass, value::bigint, called)
  FROM unnest($1::text[], $2::text[], $3::boolean[]) AS sequence(name, value, called)
`;

interface SeededTable {
  /** The columns a restore writes, which is every one but the generated ones. */
  columns: string[];
  name: string;
}

/**
 * What a migration state looks like, shared by every instance brought to it.
 *
 * Only the shape lives here — which tables exist, and which of them `establish`
 * put rows in. The rows themselves belong to the instance (see `Snapshot`).
 */
interface Baseline {
  /**
   * Whether truncating `truncatable` would cascade into a seeded table, which a
   * foreign key from a seeded table to an empty one is enough for. The fast path
   * cannot be trusted for a state like that, so every write takes the restore.
   */
  cascadesIntoSeeded: boolean;
  /** Tables `establish` left rows in, and so the ones a reset has to put back. */
  seeded: SeededTable[];
  /** Tables the reset empties — every table except the ones `establish` seeded. */
  truncatable: string[];
  /** Reads back which of `truncatable` hold rows, where the sequences stand, and what the seeded tables hold. */
  writeQuery: string;
}

/**
 * Exactly what one instance held the moment `establish` finished.
 *
 * Kept per instance rather than with the shared `Baseline`, because `establish`
 * is only deterministic in its shape: a migrator's bookkeeping rows carry the
 * time they were written, and so differ between any two instances.
 */
interface Snapshot {
  /** The rows of each table in `Baseline.seeded`, in the same order, as composite literals. */
  rows: string[][];
  sequences: SequencePosition[];
  /** The write state as it read when `establish` finished. */
  written: WriteState;
}

interface SequencePosition {
  called: boolean;
  name: string;
  value: string;
}

interface WriteState {
  populated: string;
  seeded: string;
  sequences: string;
}

interface PoolEntry {
  baseline: Baseline | null;
  db: AnyKysely;
  instance: PgliteInstance;
  leased: boolean;
  snapshot: Snapshot | null;
  state: MigrationState;
}

/**
 * Ends whatever transaction the lease left open.
 *
 * A test that hit a constraint inside a transaction and never rolled back hands
 * the instance over with its session aborted, where every later statement fails
 * with the same unrelated complaint — the reset's own reads included. Postgres
 * only warns when there is nothing to roll back, so running this on every
 * release is cheaper than working out whether it is needed.
 */
async function endTransaction(instance: PgliteInstance): Promise<void> {
  await instance.query('ROLLBACK');
}

async function getTables(instance: PgliteInstance): Promise<string[]> {
  // biome-ignore lint/style/useNamingConvention: PGlite instance expects snake_case.
  const { rows } = await instance.query<{ table_name: string; table_schema: string }>(TABLE_QUERY);

  return rows.map((row) => `"${row.table_schema}"."${row.table_name}"`);
}

/**
 * Builds the query that reports what a test wrote.
 *
 * One statement rather than a `SELECT 1` per table, because a rebuild used to
 * spend more time walking that loop than running the query it was helping. The
 * sequence half is the reason a table reading empty is not enough on its own: a
 * test that inserted and then deleted its own rows leaves a sequence advanced,
 * and nothing but `restoreSequences` puts that back.
 *
 * The seeded half hashes every row of every table `establish` left rows in.
 * Asking whether those tables are empty says nothing — they never are — so the
 * only way to see a test's insert, update or delete there is to compare what
 * they hold. `ONLY` keeps an inheritance parent from counting its children's
 * rows, which are hashed (and restored) as their own table's.
 */
function createWriteQuery(truncatable: string[], seeded: string[]): string {
  const candidates = truncatable
    .map((table) => `('${table.replaceAll("'", "''")}', EXISTS(SELECT 1 FROM ${table}))`)
    .join(', ');
  const populated =
    truncatable.length === 0
      ? `''`
      : `coalesce((
          SELECT string_agg(name, E'\\x01' ORDER BY name)
          FROM (VALUES ${candidates}) AS candidate(name, populated)
          WHERE populated
        ), '')`;
  const seededHash =
    seeded.length === 0
      ? `''`
      : `md5(concat_ws(',', ${seeded
          .map(
            (table) =>
              `(SELECT count(*)::text || ':' || md5(coalesce(string_agg(t::text, ',' ORDER BY t::text), '')) FROM ONLY ${table} AS t)`,
          )
          .join(', ')}))`;

  return `
    SELECT ${populated} AS populated, ${seededHash} AS seeded, coalesce((
      SELECT md5(string_agg(
        schemaname || '.' || sequencename || ':' || coalesce(last_value::text, ''),
        ',' ORDER BY schemaname, sequencename
      )) FROM pg_catalog.pg_sequences
    ), '') AS sequences
  `;
}

async function getWriteState(instance: PgliteInstance, writeQuery: string): Promise<WriteState> {
  const { rows } = await instance.query<WriteState>(writeQuery);

  return rows[0] ?? { populated: '', seeded: '', sequences: '' };
}

function getPopulatedTables(state: WriteState): string[] {
  return state.populated.length > 0 ? state.populated.split(SEPARATOR) : [];
}

/**
 * Reads the shape a given migration state leaves behind: which tables the reset
 * is allowed to empty, which it has to put back as they were, and whether a
 * truncate of the first set would reach into the second.
 *
 * The tables `establish` seeds include the migrator's own bookkeeping, without
 * which the next rebuild would try to replay migrations over a live schema — and
 * any rows a migration inserts itself, which a test is just as free to change.
 */
async function readBaseline(instance: PgliteInstance): Promise<Baseline> {
  const tables = await getTables(instance);
  const populated = getPopulatedTables(await getWriteState(instance, createWriteQuery(tables, [])));
  const truncatable = tables.filter((table) => !populated.includes(table));
  const seededNames = tables.filter((table) => populated.includes(table));
  const seeded: SeededTable[] = [];

  for (const name of seededNames) {
    const { rows } = await instance.query<{ name: string }>(INSERTABLE_COLUMN_QUERY, [name]);

    seeded.push({ columns: rows.map((row) => row.name), name });
  }

  const { rows: foreignKeys } = await instance.query<{ referenced: string; referencing: string }>(FOREIGN_KEY_QUERY);

  return {
    cascadesIntoSeeded: foreignKeys.some(
      ({ referenced, referencing }) => truncatable.includes(referenced) && seededNames.includes(referencing),
    ),
    seeded,
    truncatable,
    writeQuery: createWriteQuery(truncatable, seededNames),
  };
}

/** Reads back everything a restore needs to put an instance where `establish` left it. */
async function readSnapshot(instance: PgliteInstance, baseline: Baseline): Promise<Snapshot> {
  const rows: string[][] = [];

  for (const table of baseline.seeded) {
    // Physical order, so a test reading without an `ORDER BY` sees the rows
    // come back the way they would have from a fresh `establish`.
    const { rows: result } = await instance.query<{ rows: string[] }>(
      `SELECT array(SELECT t::text FROM ONLY ${table.name} AS t ORDER BY t.ctid) AS rows`,
    );

    rows.push(result[0]?.rows ?? []);
  }

  const { rows: sequences } = await instance.query<SequencePosition>(SEQUENCE_QUERY);

  return {
    rows,
    sequences,
    written: await getWriteState(instance, baseline.writeQuery),
  };
}

/**
 * Puts every sequence back where `establish` left it.
 *
 * `RESTART IDENTITY` would not be enough: it returns a sequence to its start,
 * which is only where `establish` left it if nothing was ever drawn from it —
 * and it never touches a sequence no truncated table owns.
 */
async function restoreSequences(instance: PgliteInstance, snapshot: Snapshot): Promise<void> {
  if (snapshot.sequences.length === 0) {
    return;
  }

  await instance.query(SEQUENCE_RESTORE_QUERY, [
    snapshot.sequences.map((sequence) => sequence.name),
    snapshot.sequences.map((sequence) => sequence.value),
    snapshot.sequences.map((sequence) => sequence.called),
  ]);
}

/**
 * Empties every table and writes the seeded rows back, in one transaction.
 *
 * Replica mode is what makes the order of the inserts irrelevant: foreign keys
 * are enforced by triggers, and so are whatever audit or denormalizing triggers
 * a migration hung off a seeded table, none of which should fire for rows that
 * were already consistent when they were read. `OVERRIDING SYSTEM VALUE` lets
 * an identity column take back the value it had rather than drawing a new one.
 */
async function restoreSeeded(instance: PgliteInstance, baseline: Baseline, snapshot: Snapshot): Promise<void> {
  const tables = [...baseline.truncatable, ...baseline.seeded.map((table) => table.name)];

  await instance.query('BEGIN');

  try {
    await instance.query('SET LOCAL session_replication_role = replica');
    await instance.query(`TRUNCATE ${tables.join(', ')} RESTART IDENTITY CASCADE`);

    for (const [index, table] of baseline.seeded.entries()) {
      const rows = snapshot.rows[index] ?? [];

      if (rows.length === 0 || table.columns.length === 0) {
        continue;
      }

      const selected = table.columns.map((column) => `(seeded_row::${table.name}).${column}`).join(', ');

      await instance.query(
        `INSERT INTO ${table.name} (${table.columns.join(', ')}) OVERRIDING SYSTEM VALUE
         SELECT ${selected} FROM unnest($1::text[]) AS seeded_row`,
        [rows],
      );
    }

    await restoreSequences(instance, snapshot);
    await instance.query('COMMIT');
  } catch (error) {
    await instance.query('ROLLBACK');

    throw error;
  }
}

/**
 * Boots a fixed set of pglite instances in the calling process and lends them
 * out, one test at a time, over a unix socket.
 *
 * The ceiling on live databases stops being a `maxWorkers` convention every
 * test file has to be filed under, and becomes the pool size — a test that
 * never asks for a lease is never throttled, whatever its file is named.
 */
export async function createPglitePool(config: PglitePoolConfig): Promise<PglitePool> {
  const size = config.size ?? DEFAULT_SIZE;
  const entries: PoolEntry[] = [];
  const waiting: Array<{ resolve: (entry: PoolEntry) => void; state: MigrationState }> = [];
  // `establish` is deterministic, so every instance brought to a given state has
  // the same tables and the same seeded rows. Reading that back is most of what
  // a rebuild costs once the migrations themselves are done, and the migration
  // tests rebuild the same handful of states over and over.
  const baselines = new Map<string, Baseline>();
  // Assigned once the socket directory exists, further down. Nothing can log
  // before then: every path that logs runs in response to a worker, and no
  // worker can connect until the server is listening in that directory.
  let log: PoolLog = NO_POOL_LOG;

  async function getBaseline(instance: PgliteInstance, state: MigrationState): Promise<Baseline> {
    const key = getStateKey(state);
    const cached = baselines.get(key);

    if (cached) {
      return cached;
    }

    const baseline = await readBaseline(instance);
    baselines.set(key, baseline);

    return baseline;
  }

  for (let index = 0; index < size; index += 1) {
    const instance = await config.createInstance();
    const db = config.createQueryBuilder(instance);

    await config.establish(db, undefined);
    await createSchemaChangeDetector(instance);

    const baseline = await getBaseline(instance, undefined);

    entries.push({
      baseline,
      db,
      instance,
      leased: false,
      snapshot: await readSnapshot(instance, baseline),
      state: undefined,
    });
  }

  /**
   * Puts the data back to exactly what `establish` left, rather than rebuilding
   * the schema.
   *
   * Replaying every migration is what a test file used to pay once; charging it
   * to every test instead is what made an early pool slower than the thing it
   * replaced. A truncate leaves schema, views, triggers and sequences in place,
   * which is all a test needed from the rebuild — but only for a test that left
   * the schema alone, which is what the detector is asked first.
   *
   * Most tests only write to tables that started empty, and for those emptying
   * the ones they wrote to is enough. A test that touched a seeded table — a
   * catalog row, a settings singleton — gets every table emptied and the seeded
   * rows written back, which is still far cheaper than a migration replay.
   */
  async function clearEntry(entry: PoolEntry): Promise<void> {
    if (stopping) {
      return;
    }

    await endTransaction(entry.instance);

    const { baseline, snapshot } = entry;
    const { armed, changed } = await getSchemaChangeStatus(entry.instance);

    if (baseline === null || snapshot === null || changed || !armed) {
      await setEntryState(entry, entry.state);

      return;
    }

    const written = await getWriteState(entry.instance, baseline.writeQuery);
    const seededChanged = written.seeded !== snapshot.written.seeded;

    // A test that read and wrote nothing needs no clearing at all, and plenty of
    // them do exactly that — every assertion about the schema itself, for one.
    if (written.populated === '' && written.sequences === snapshot.written.sequences && !seededChanged) {
      return;
    }

    if (seededChanged || baseline.cascadesIntoSeeded) {
      try {
        await restoreSeeded(entry.instance, baseline, snapshot);
      } catch (error) {
        // Something in a seeded row did not survive the trip through its text
        // form. A rebuild is slower, but it cannot get the rows wrong.
        log(`failed to restore seeded rows, rebuilding instead: ${getErrorDetail(error)}`);
        await setEntryState(entry, entry.state);
      }

      return;
    }

    const populated = getPopulatedTables(written);

    // Only what was written, because a truncate costs the same for a table that
    // is already empty. The cascade is for the empty tables that reference one
    // of these, which Postgres would otherwise refuse to truncate. Nothing is
    // populated when a test deleted its own rows, and only sequences moved.
    if (populated.length > 0) {
      await entry.instance.query(`TRUNCATE ${populated.join(', ')} CASCADE`);
    }

    await restoreSequences(entry.instance, snapshot);
  }

  async function setEntryState(entry: PoolEntry, state: MigrationState): Promise<void> {
    await config.wipe(entry.db);
    await config.establish(entry.db, state);
    // Last, so the detector starts from a schema it did not watch being built,
    // and so `wipe` dropping the schema it lives in cannot leave it half-armed.
    await createSchemaChangeDetector(entry.instance);

    const baseline = await getBaseline(entry.instance, state);

    entry.baseline = baseline;
    entry.snapshot = await readSnapshot(entry.instance, baseline);
    entry.state = state;
  }

  /**
   * Hands out an instance already sitting at the requested state where one is
   * free, since matching costs a truncate and mismatching costs a migration
   * replay. Only the migration-step tests ask for anything but the default.
   */
  async function acquireEntry(state: MigrationState): Promise<PoolEntry> {
    const free = entries.filter((e) => !e.leased);
    const chosen = free.find((e) => isReusable(e, state)) ?? free[0];

    if (chosen) {
      chosen.leased = true;
    }

    const entry =
      chosen
      ?? (await new Promise<PoolEntry>((resolve) => {
        waiting.push({ resolve, state });
      }));

    if (isReusable(entry, state)) {
      return entry;
    }

    try {
      await setEntryState(entry, state);
    } catch (error) {
      // Handing the instance back matters more than this one failure: a lease
      // held by a migration that threw would take the instance out of the pool
      // for the rest of the run, and every later test would queue behind it
      // with nothing to say why.
      surrenderEntry(entry);

      throw error;
    }

    return entry;
  }

  /**
   * Whether an instance can be lent out as it stands.
   *
   * The missing baseline is the half that matters: an entry whose clearing
   * threw is still sitting at its old state, so asking only about the state
   * hands the next test the instance that just failed — and it fails again, on
   * something that has nothing to do with what it was testing.
   */
  function isReusable(entry: PoolEntry, state: MigrationState): boolean {
    return entry.state === state && entry.baseline !== null;
  }

  /** Makes the next lease to take this instance rebuild it, whatever state it asks for. */
  function requireRebuild(entry: PoolEntry): void {
    entry.baseline = null;
    entry.snapshot = null;
  }

  function surrenderEntry(entry: PoolEntry): void {
    // The state is unknown after a failed rebuild, so a truncate cannot be trusted.
    requireRebuild(entry);

    const next = waiting.shift();

    if (next) {
      next.resolve(entry);

      return;
    }

    entry.leased = false;
  }

  /**
   * Answers the releasing worker straight away and clears behind it. The test
   * that just finished has nothing left to learn from the wait, and the next
   * one only blocks if the pool is actually contended.
   *
   * A first waiter that wants another state gets the instance uncleared, since
   * it rebuilds the instance anyway and would throw the clearing away.
   */
  function releaseEntry(entry: PoolEntry): void {
    const first = waiting[0];

    if (first && first.state !== entry.state && !stopping) {
      // Taken off the queue before the wait below, so another release cannot
      // serve it as well.
      waiting.shift();
      requireRebuild(entry);

      void endTransaction(entry.instance)
        .catch((error: unknown) => {
          // The rebuild runs either way. If the instance really is broken, that
          // fails too, and reports it to the lease that asked.
          log(`failed to end the transaction of a pooled database: ${getErrorDetail(error)}`);
        })
        .then(() => {
          first.resolve(entry);
        });

      return;
    }

    void clearEntry(entry).then(
      () => {
        const next = waiting.shift();

        if (next) {
          next.resolve(entry);

          return;
        }

        entry.leased = false;
      },
      (error: unknown) => {
        // Same reasoning as a failed acquire, and louder: nobody is awaiting
        // this, so an unhandled rejection here would take the pool process down
        // and leave every worker waiting on a socket that will never answer.
        // It goes to the pool's log because this process was forked with its
        // output ignored, which is where every one of these used to end up.
        log(`failed to clear a pooled database: ${getErrorDetail(error)}`);
        surrenderEntry(entry);
      },
    );
  }

  const sockets = new Set<Socket>();
  let lastUsedAt = Date.now();
  let stopping = false;
  const server = createServer(handleConnection);

  function handleConnection(socket: Socket): void {
    let leased: PoolEntry | null = null;
    lastUsedAt = Date.now();
    sockets.add(socket);
    // Requests are answered strictly in order: Kysely treats a lease as one
    // connection, and a reset arriving mid-query would wipe out its own results.
    let pending = Promise.resolve();

    async function handleRequest(request: PoolRequest): Promise<PoolResponse> {
      if (request.op === 'acquire') {
        if (leased !== null) {
          throw new Error('Received a second "acquire" on a connection already holding a lease.');
        }

        leased = await acquireEntry(request.state);

        return { id: request.id };
      }

      if (leased === null) {
        throw new Error(`Received "${request.op}" from a connection holding no lease.`);
      }

      if (request.op === 'release') {
        const released = leased;
        leased = null;
        releaseEntry(released);

        return { id: request.id };
      }

      if (request.op === 'reset') {
        await clearEntry(leased);

        return { id: request.id };
      }

      const { affectedRows, rows } = await leased.instance.query(request.sql, [...request.parameters], {
        rowMode: 'object',
      });

      return {
        id: request.id,
        numAffectedRows: affectedRows == null ? undefined : BigInt(affectedRows),
        rows,
      };
    }

    socket.on(
      'data',
      createFrameReader<PoolRequest>((request) => {
        pending = pending.then(async () => {
          try {
            sendFrame(socket, await handleRequest(request));
          } catch (error) {
            sendFrame(socket, { error: getSerializedError(error), id: request.id });
          }
        });
      }),
    );

    // A worker that crashes, or one whose test forgot to destroy its database,
    // still closes its socket — so the lease is the connection, and no
    // bookkeeping mistake in a test can strand an instance.
    socket.on('close', () => {
      lastUsedAt = Date.now();
      sockets.delete(socket);

      // Asked only once every earlier request is done. An acquire still queued
      // here is granted later, and nobody is left to release it.
      pending = pending.then(() => {
        if (leased === null) {
          return;
        }

        const released = leased;
        leased = null;
        releaseEntry(released);
      });
    });

    socket.on('error', () => {
      socket.destroy();
    });
  }

  const socketDirectory = await mkdtemp(join(tmpdir(), 'pglite-pool-'));
  const socketPath = join(socketDirectory, 'pool.sock');
  const logPath = join(socketDirectory, 'pool.log');

  log = createPoolLog(logPath);

  try {
    await listen(server, socketPath);
  } catch (error) {
    // Nothing has been put in the directory yet, and the process this runs in
    // exits straight after. Leaving it is how a pool that failed to start
    // litters the temp directory with empty ones nobody can trace to anything.
    await rm(socketDirectory, { force: true, recursive: true });

    throw error;
  }

  return {
    lastUsedAt: () => (sockets.size > 0 ? Date.now() : lastUsedAt),
    logPath,
    socketPath,
    stop: async () => {
      // Destroying the sockets below fires every close handler, and clearing an
      // instance whose database is about to be torn down only produces noise.
      stopping = true;

      for (const socket of sockets) {
        socket.destroy();
      }

      await close(server);

      for (const entry of entries) {
        await entry.db.destroy();
      }
    },
  };
}

/** Distinguishes the two stateless states from a step that happens to be named for one. */
function getStateKey(state: MigrationState): string {
  if (state === undefined) {
    return 'all:';
  }

  if (state === null) {
    return 'none:';
  }

  return `step:${state}`;
}

async function listen(server: Server, socketPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);

        return;
      }

      resolve();
    });
  });
}

function getErrorDetail(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}
