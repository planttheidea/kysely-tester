/**
 * Set to run the suites against the oldest `@electric-sql/pglite` the peer range
 * still admits, installed beside the current one under an npm alias. See
 * `test:pglite-0.5`.
 */
export const PGLITE_LEGACY_VARIABLE = 'PGLITE_LEGACY';

/** The alias the legacy driver is installed under. */
export const PGLITE_LEGACY_PACKAGE = '@electric-sql/pglite-0.5';

export function isPgliteLegacy(): boolean {
  return !!process.env[PGLITE_LEGACY_VARIABLE];
}
