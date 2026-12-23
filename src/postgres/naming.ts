import { createHash, randomBytes } from 'node:crypto';
import type { MigrationState } from '../pglite/internalTypes.js';

const PREFIX = 'kysely_tester';
const DATABASE_NAME = /^kysely_tester_([0-9a-f]{12})_(?:building|lease|template)_[0-9a-f]{16}$/;

/** Short enough that every name built from it fits in Postgres's 63 bytes. */
export function createRunId(): string {
  return randomBytes(6).toString('hex');
}

export function createLeaseName(runId: string): string {
  return `${PREFIX}_${runId}_lease_${randomBytes(8).toString('hex')}`;
}

export interface TemplateNames {
  /** Where the template is built. Only ever holds unfinished work. */
  building: string;
  /** What a finished template is renamed to, so the name existing means it is complete. */
  template: string;
}

export function getTemplateNames(runId: string, factoryName: string, state: MigrationState): TemplateNames {
  // Serialized rather than joined, so no step name can be mistaken for the
  // whole list, the bare state, or another factory's step.
  const key = JSON.stringify([factoryName, state === undefined ? 'all' : 'state', state ?? null]);
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 16);

  return { building: `${PREFIX}_${runId}_building_${hash}`, template: `${PREFIX}_${runId}_template_${hash}` };
}

/** The run that created a database, or `undefined` for one this package did not name. */
export function getRunId(databaseName: string): string | undefined {
  return DATABASE_NAME.exec(databaseName)?.[1];
}

/**
 * Folds a name into the positive half of an `int4`, for an advisory lock key.
 *
 * Positive only because `pg_locks` reports the key as an unsigned `oid`. Two
 * names sharing a key is harmless: templates build one after the other instead
 * of together, and a dead run's leftovers wait for the live one to finish.
 */
export function getLockKey(name: string): number {
  return createHash('sha256').update(name).digest().readUInt32BE(0) >>> 1;
}
