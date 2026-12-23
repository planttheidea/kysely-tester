/** What a worker needs to know about the run the global setup started. */
export interface PostgresRun {
  connectionString: string;
  id: string;
}

const CONNECTION_STRING_VARIABLE = 'KYSELY_TESTER_POSTGRES_URL';
const RUN_ID_VARIABLE = 'KYSELY_TESTER_POSTGRES_RUN_ID';

/** Hands a run to the workers, which inherit the environment they are started with. */
export function publishRun(run: PostgresRun): void {
  process.env[CONNECTION_STRING_VARIABLE] = run.connectionString;
  process.env[RUN_ID_VARIABLE] = run.id;
}

export function unpublishRun(): void {
  // Removed rather than set to `undefined`, which `process.env` would store as
  // the truthy string "undefined".
  Reflect.deleteProperty(process.env, CONNECTION_STRING_VARIABLE);
  Reflect.deleteProperty(process.env, RUN_ID_VARIABLE);
}

export function getPublishedRun(): PostgresRun {
  const connectionString = process.env[CONNECTION_STRING_VARIABLE];
  const id = process.env[RUN_ID_VARIABLE];

  if (!connectionString || !id) {
    throw new Error(
      'No Postgres run is active. Add a module exporting `createPostgresGlobalSetup(…)` to the vitest `globalSetup` list.',
    );
  }

  return { connectionString, id };
}
