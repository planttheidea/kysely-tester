import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { execa } from 'execa';
import { withDatabase } from '../src/postgres/connectionString.js';
import { createPostgresGlobalSetup } from '../src/postgres/globalSetup.js';
import type { PostgresGlobalSetup, PostgresGlobalSetupOptions } from '../src/postgres/internalTypes.js';
import { createPostgresLeaseFactory } from '../src/postgres/lease.js';
import { createRunId } from '../src/postgres/naming.js';
import { getPublishedRun } from '../src/postgres/run.js';
import { openOwnerClient } from '../src/postgres/session.js';
import {
  establishCounters,
  getDatabaseName,
  getDatabaseNames,
  getUrlAs,
  waitFor,
  withClient,
} from './__helpers__/postgresFixtures.js';
import { getServerUrl } from './__helpers__/postgresServer.js';

const BUILT_ENTRY = pathToFileURL(join(import.meta.dirname, '..', 'dist', 'es', 'index.mjs')).href;

const factory = createPostgresLeaseFactory({ establish: establishCounters, name: 'counters' });
const originalEnvironment = { ...process.env };

afterEach(() => {
  // These tests publish runs of their own over the one the suite is part of.
  for (const name of ['KYSELY_TESTER_POSTGRES_URL', 'KYSELY_TESTER_POSTGRES_RUN_ID']) {
    process.env[name] = originalEnvironment[name];
  }
});

function createSetup(options: Partial<PostgresGlobalSetupOptions> = {}): PostgresGlobalSetup {
  const created = createPostgresGlobalSetup({ connectionString: getServerUrl(), ...options });

  onTestFinished(async () => {
    await created.teardown();
  });

  return created;
}

async function startRun(
  options?: Partial<PostgresGlobalSetupOptions>,
): Promise<{ id: string; teardown: () => Promise<void> }> {
  const { setup, teardown } = createSetup(options);

  await setup();

  return { id: getPublishedRun().id, teardown };
}

async function createDatabase(name: string): Promise<string> {
  await withClient(async (client) => client.query(`CREATE DATABASE "${name}"`));
  onTestFinished(async () => {
    await withClient(async (client) => client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
  });

  return name;
}

/** Runs a module in a process of its own, as a vitest worker would be. */
function runWorker(source: string) {
  return execa('node', ['--input-type=module', '--eval', source], { reject: false });
}

describe('teardown', () => {
  test('drops the run’s leases and templates, and nothing else', async () => {
    const unrelated = await createDatabase(`unrelated_${createRunId()}`);
    const lookalike = await createDatabase(`kysely_tester_${createRunId()}_mine`);
    const { id, teardown } = await startRun();

    await factory.getLease();
    await factory.getLease({ state: null });
    expect(await getDatabaseNames(id)).toHaveLength(4);

    await teardown();

    expect(await getDatabaseNames(id)).toEqual([]);
    expect(await getDatabaseNames(`^(${unrelated}|${lookalike})$`)).toHaveLength(2);
  });

  test('leaves another live run alone', async () => {
    const first = await startRun();
    const held = await factory.getLease();
    const second = await startRun();

    await factory.getLease();
    await second.teardown();

    expect(await getDatabaseNames(first.id)).toHaveLength(2);
    await held.release();
  });

  test('drops what a killed worker was holding', async () => {
    const { id, teardown } = await startRun();
    const { signal } = await runWorker(`
      import { createPostgresLeaseFactory } from '${BUILT_ENTRY}';

      const { getLease } = createPostgresLeaseFactory({ establish: async () => {}, name: 'killed' });

      await getLease();
      process.kill(process.pid, 'SIGKILL');
    `);

    expect(signal).toBe('SIGKILL');
    expect(await getDatabaseNames(id)).toHaveLength(2);

    await teardown();

    expect(await getDatabaseNames(id)).toEqual([]);
  });

  test('cannot be outrun by a worker that is still leasing', async () => {
    const { id, teardown } = await startRun();
    let leased = 0;
    let stopped: unknown;
    const worker = (async () => {
      try {
        for (;;) {
          await factory.getLease();
          leased += 1;
        }
      } catch (error) {
        stopped = error;
      }
    })();

    await vi.waitFor(() => {
      expect(leased).toBeGreaterThan(2);
    });
    await teardown();
    await worker;

    expect(stopped).toBeInstanceOf(Error);
    expect(await getDatabaseNames(id)).toEqual([]);
  });

  test('lets a lease be released afterwards', async () => {
    const { teardown } = await startRun();
    const held = await factory.getLease();

    await teardown();

    await expect(held.release()).resolves.toBeUndefined();
  });

  test('waits for the last of several callers', async () => {
    const { setup, teardown } = createSetup();

    await setup();
    await setup();

    const { id } = getPublishedRun();

    await factory.getLease();
    await teardown();
    expect(await getDatabaseNames(id)).toHaveLength(2);
    await teardown();
    expect(await getDatabaseNames(id)).toEqual([]);
  });

  test('leaves no run behind for a worker to find', async () => {
    const { teardown } = await startRun();

    await teardown();

    expect(() => factory.createLease()).toThrow('No Postgres run is active');
  });
});

describe('leftovers', () => {
  test('of a dead run are dropped by the next setup', async () => {
    const dead = createRunId();

    await createDatabase(`kysely_tester_${dead}_template_${'a'.repeat(16)}`);
    await createDatabase(`kysely_tester_${dead}_building_${'a'.repeat(16)}`);
    await createDatabase(`kysely_tester_${dead}_lease_${'b'.repeat(16)}`);
    await startRun();

    expect(await getDatabaseNames(dead)).toEqual([]);
  });

  test('stay when asked to', async () => {
    const dead = createRunId();

    await createDatabase(`kysely_tester_${dead}_lease_${'b'.repeat(16)}`);
    await startRun({ removeLeftovers: false });

    expect(await getDatabaseNames(dead)).toHaveLength(1);
  });

  test('are not mistaken for a live run that connects through another database', async () => {
    const elsewhere = await createDatabase(`elsewhere_${createRunId()}`);
    const live = { connectionString: withDatabase(getServerUrl(), elsewhere), id: createRunId() };
    const owner = await openOwnerClient(live);

    await createDatabase(`kysely_tester_${live.id}_lease_${'c'.repeat(16)}`);
    await startRun();
    expect(await getDatabaseNames(live.id)).toHaveLength(1);

    await owner.end();
    await startRun();
    expect(await getDatabaseNames(live.id)).toEqual([]);
  });
});

describe('several worker processes', () => {
  test('build one template between them', async () => {
    const { id } = await startRun();
    const log = await createDatabase(`log_${createRunId()}`);
    const logUrl = withDatabase(getServerUrl(), log);

    await withClient(async (client) => client.query('CREATE TABLE built (pid int)'), logUrl);

    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        runWorker(`
          import pg from 'pg';
          import { createPostgresLeaseFactory } from '${BUILT_ENTRY}';

          const { getLease } = createPostgresLeaseFactory({
            establish: async () => {
              const client = new pg.Client({ connectionString: '${logUrl}' });

              await client.connect();
              await client.query('INSERT INTO built VALUES ($1)', [process.pid]);
              await client.end();
              await new Promise((resolve) => setTimeout(resolve, 200));
            },
            name: 'shared',
          });

          const lease = await getLease();
          await lease.release();
        `),
      ),
    );

    expect(results.map(({ exitCode, stderr }) => ({ exitCode, stderr }))).toEqual(
      results.map(() => ({ exitCode: 0, stderr: '' })),
    );

    const { rowCount } = await withClient(async (client) => client.query('SELECT 1 FROM built'), logUrl);

    expect(rowCount).toBe(1);
    expect(await getDatabaseNames(`${id}_template`)).toHaveLength(1);
  });

  test('recover from one that died partway through a build', async () => {
    const { id } = await startRun();
    const { signal } = await runWorker(`
      import { createPostgresLeaseFactory } from '${BUILT_ENTRY}';

      const { getLease } = createPostgresLeaseFactory({
        establish: async () => process.kill(process.pid, 'SIGKILL'),
        name: 'counters',
      });

      await getLease();
    `);

    expect(signal).toBe('SIGKILL');
    expect(await getDatabaseNames(id)).toEqual([expect.stringContaining('_building_')]);

    const db = (await factory.getLease()).getKysely();

    expect(await db.introspection.getTables()).toHaveLength(2);
    expect(await getDatabaseNames(`${id}_building`)).toEqual([]);
  });
});

describe('the owner’s connection', () => {
  test('is replaced when it is lost', async () => {
    const { id } = await startRun();

    await withClient(async (client) => {
      const getOwners = async () => {
        const { rows } = await client.query<{ pid: number }>(
          `SELECT DISTINCT pid FROM pg_locks
           WHERE locktype = 'advisory' AND objid::bigint = ('x' || substr(encode(sha256($1), 'hex'), 1, 8))::bit(32)::bigint >> 1`,
          [Buffer.from(id)],
        );

        return rows.map((row) => row.pid);
      };
      const [before] = await getOwners();

      expect(before).toBeDefined();
      await client.query('SELECT pg_terminate_backend($1)', [before]);
      await waitFor(async () => {
        const owners = await getOwners();

        return owners.length === 1 && owners[0] !== before;
      });
    });

    await expect(factory.getLease()).resolves.toBeDefined();
  });
});

describe('the role it connects as', () => {
  async function createRole(attributes: string): Promise<string> {
    const role = `role_${createRunId()}`;

    await withClient(async (client) => client.query(`CREATE ROLE ${role} LOGIN PASSWORD 'hunter2' ${attributes}`));
    onTestFinished(async () => {
      await withClient(async (client) => client.query(`DROP ROLE ${role}`));
    });

    return role;
  }

  test('is told when it lacks CREATEDB', async () => {
    const role = await createRole('NOCREATEDB');
    const { setup } = createSetup({ connectionString: getUrlAs(role, 'hunter2') });

    await expect(setup()).rejects.toThrow(`The Postgres role "${role}" needs the CREATEDB privilege`);
  });

  test('needs nothing more than CREATEDB', async () => {
    const role = await createRole('CREATEDB');
    const { id, teardown } = await startRun({ connectionString: getUrlAs(role, 'hunter2') });
    const held = await factory.getLease();
    const abandoned = await factory.getLease();

    expect(await held.getKysely().introspection.getTables()).toHaveLength(2);
    expect(getDatabaseName(abandoned.connectionString)).toContain(id);
    await held.release();
    await teardown();
    expect(await getDatabaseNames(id)).toEqual([]);
  });

  test('is told why a stronger role’s connection keeps a lease alive', async () => {
    const role = await createRole('CREATEDB');
    const { teardown } = await startRun({ connectionString: getUrlAs(role, 'hunter2') });
    const held = await factory.getLease();

    await withClient(
      async () => {
        await expect(held.release()).rejects.toThrow('may not close another role’s connection'.replace('’', "'"));
      },
      withDatabase(getServerUrl(), getDatabaseName(held.connectionString)),
    );
    await teardown();
  });
});

describe('a setup that fails', () => {
  test.each([
    ['a malformed URL', 'postgres://u:hunter2@localhost:notaport/app'],
    ['a refused connection', 'postgres://u:hunter2@127.0.0.1:1/app'],
  ])('keeps the password out of the error for %s', async (_, connectionString) => {
    const { setup } = createSetup({ connectionString });
    const error: unknown = await setup().catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(Error);
    expect(inspect(error, { depth: 10, showHidden: true })).not.toContain('hunter2');
  });

  test('keeps the password out of the error for a rejected login', async () => {
    const { setup } = createSetup({ connectionString: getUrlAs('nobody', 'hunter2') });
    const error: unknown = await setup().catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({ code: '28P01' });
    expect(inspect(error, { depth: 10, showHidden: true })).not.toContain('hunter2');
  });

  test('can be tried again', async () => {
    let url = 'nonsense';
    const { setup } = createSetup({ connectionString: () => url });

    await expect(setup()).rejects.toThrow('not a valid');
    url = getServerUrl();
    await expect(setup()).resolves.toBeUndefined();
  });

  test('is what a second server in the same process gets', async () => {
    await startRun();

    const { setup } = createSetup({ connectionString: withDatabase(getServerUrl(), 'template1') });

    await expect(setup()).rejects.toThrow('uses a different connection string');
  });
});
