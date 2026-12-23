import type { KyselyPlugin } from 'kysely';
import { Kysely, PostgresDialect } from 'kysely';
import { loadPg } from './driver.js';

interface OpenKysely<Schema> {
  /** Starts closing the pool. Not awaitable, because a query stuck on a lock would hold it open. */
  close: () => void;
  db: Kysely<Schema>;
}

interface OpenKyselyOptions {
  connectionString: string;
  max?: number;
  plugins?: KyselyPlugin[];
}

export function openKysely<Schema>({ connectionString, max, plugins }: OpenKyselyOptions): OpenKysely<Schema> {
  const { Client, Pool } = loadPg();
  const pool = new Pool({ connectionString, max });
  let ending: Promise<void> | undefined;

  // Dropping the database cuts off any connection still open, which `pg` reports
  // as an `error` event on whichever of the two holds it at the time. Without a
  // listener, that would crash the worker over a lease it had finished with.
  pool.on('error', () => undefined);
  pool.on('connect', (client) => {
    client.on('error', () => undefined);
  });

  async function end(): Promise<void> {
    // `pg` rejects a second `end`, and both the test and the lease may ask.
    ending ??= pool.end();

    await ending;
  }

  return {
    close: () => {
      end().catch(() => undefined);
    },
    db: new Kysely<Schema>({
      // `Client` and `options` are what Kysely opens a second connection from, to
      // cancel a query that was aborted.
      dialect: new PostgresDialect({
        pool: { Client, connect: async () => await pool.connect(), end, options: pool.options },
      }),
      plugins: plugins ?? [],
    }),
  };
}
