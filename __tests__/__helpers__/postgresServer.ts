import { randomBytes } from 'node:crypto';
import { execa } from 'execa';
import { Client } from 'pg';

const URL_VARIABLE = 'TEST_POSTGRES_URL';
const DEFAULT_IMAGE = 'postgres:18';
const START_TIMEOUT = 60_000;

// The container is thrown away after the run, so nothing it holds has to survive
// a crash, and waiting on the disk only slows the tests down.
const DURABILITY_OFF = ['-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off'];

let container: string | undefined;

/**
 * Makes sure there is a Postgres server for the tests, and publishes its URL.
 *
 * Uses the one `TEST_POSTGRES_URL` names where it is set, as CI does. Otherwise
 * it starts a container on a free port: `TEST_POSTGRES_IMAGE`, or Postgres 18.
 */
export async function startPostgresServer(): Promise<void> {
  if (process.env[URL_VARIABLE]) {
    return;
  }

  const image = process.env.TEST_POSTGRES_IMAGE ?? DEFAULT_IMAGE;
  const password = randomBytes(12).toString('hex');

  try {
    const { stdout } = await execa(
      'docker',
      [
        'run',
        '--detach',
        '--rm',
        '--env',
        'POSTGRES_PASSWORD',
        '--publish',
        '127.0.0.1::5432',
        image,
        ...DURABILITY_OFF,
      ],
      { env: { POSTGRES_PASSWORD: password } },
    );

    container = stdout.trim();
  } catch (error) {
    throw new Error(`Could not start "${image}". Start Docker, or set ${URL_VARIABLE} to a server the tests can use.`, {
      cause: error,
    });
  }

  const { stdout: address } = await execa('docker', ['port', container, '5432/tcp']);
  const url = `postgres://postgres:${password}@${address.trim()}/postgres`;

  try {
    await waitUntilReady(url);
  } catch (error) {
    await stopPostgresServer();

    throw error;
  }

  process.env[URL_VARIABLE] = url;
}

/** Stops the server only if it was started here. */
export async function stopPostgresServer(): Promise<void> {
  if (!container) {
    return;
  }

  await execa('docker', ['stop', '--time', '2', container]);
  container = undefined;
  Reflect.deleteProperty(process.env, URL_VARIABLE);
}

async function waitUntilReady(connectionString: string): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT;

  for (;;) {
    const client = new Client({ connectionString });

    try {
      client.on('error', () => undefined);
      await client.connect();
      await client.query('SELECT 1');

      return;
    } catch (error) {
      if (Date.now() > deadline) {
        throw error;
      }

      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      await client.end().catch(() => undefined);
    }
  }
}

export function getServerUrl(): string {
  const url = process.env[URL_VARIABLE];

  if (!url) {
    throw new Error(`${URL_VARIABLE} is not set, so the global setup did not run.`);
  }

  return url;
}
