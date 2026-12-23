import { createPostgresGlobalSetup } from '../../src/postgres/globalSetup.js';
import { getServerUrl, startPostgresServer, stopPostgresServer } from './postgresServer.js';

/** The case where the URL is only known once the caller's own setup has started a server. */
const postgres = createPostgresGlobalSetup({ connectionString: getServerUrl });

export async function setup(): Promise<void> {
  await startPostgresServer();
  await postgres.setup();
}

export async function teardown(): Promise<void> {
  await postgres.teardown();
  await stopPostgresServer();
}
