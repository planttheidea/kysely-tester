import type { PGlite as CurrentPGlite } from '@electric-sql/pglite';
import { isPgliteLegacy, PGLITE_LEGACY_PACKAGE } from './pgliteVersion.js';

/**
 * Picked here, at import time, rather than through a vitest `resolve.alias`:
 * the pool builds its instances in a forked process that loads this module
 * through Node directly, where no vitest config applies. The fork inherits the
 * environment, so both sides land on the same driver.
 *
 * Typed as the current driver so the fixtures typecheck against one API; the
 * legacy run is what proves the two remain interchangeable at runtime.
 */
export const { PGlite } = (
  isPgliteLegacy() ? await import(PGLITE_LEGACY_PACKAGE) : await import('@electric-sql/pglite')
) as { PGlite: typeof CurrentPGlite };

export type PGlite = CurrentPGlite;
