import { sql } from 'kysely';
import { Client } from 'pg';
import type { MigrationState } from '../../src/pglite/internalTypes.js';
import { withDatabase } from '../../src/postgres/connectionString.js';
import type { AnyKysely } from '../../src/types.js';
import { getServerUrl } from './postgresServer.js';

export interface CounterSchema {
  counter: { id: number; label: string; value: number };
}

const STEPS = [
  {
    name: 'createCounter',
    up: async (db: AnyKysely) => {
      await sql`
        CREATE TABLE counter (
          id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          label text NOT NULL,
          value int NOT NULL DEFAULT 0
        )
      `.execute(db);
      await sql`INSERT INTO counter (label) VALUES ('first'), ('second')`.execute(db);
    },
  },
  {
    name: 'createNote',
    up: async (db: AnyKysely) => {
      await sql`CREATE TABLE note (body text NOT NULL)`.execute(db);
    },
  },
] as const;

/** Two steps, the first of which seeds two rows. */
export async function establishCounters(db: AnyKysely, state: MigrationState): Promise<void> {
  if (state === null) {
    return;
  }

  for (const step of STEPS) {
    await step.up(db);

    if (step.name === state) {
      return;
    }
  }
}

/** Runs one piece of work over a plain connection of its own, closed afterwards. */
export async function withClient<Result>(
  work: (client: Client) => Promise<Result>,
  connectionString: string = getServerUrl(),
): Promise<Result> {
  const client = new Client({ connectionString });

  client.on('error', () => undefined);
  await client.connect();

  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

export async function getDatabaseNames(pattern: string): Promise<string[]> {
  return await withClient(async (client) => {
    const { rows } = await client.query<{ datname: string }>(
      'SELECT datname FROM pg_database WHERE datname ~ $1 ORDER BY datname',
      [pattern],
    );

    return rows.map((row) => row.datname);
  });
}

export function getDatabaseName(connectionString: string): string {
  return new URL(connectionString).pathname.slice(1);
}

/** The server's URL as another role, and optionally another database, would use it. */
export function getUrlAs(role: string, password: string, database = 'postgres'): string {
  const url = new URL(withDatabase(getServerUrl(), database));

  url.username = role;
  url.password = password;

  return url.toString();
}

/** Polls until a condition holds, for state that only another connection can see. */
export async function waitFor(condition: () => Promise<boolean>): Promise<void> {
  await vi.waitFor(
    async () => {
      if (!(await condition())) {
        throw new Error('The condition never held.');
      }
    },
    { interval: 10, timeout: 10_000 },
  );
}
