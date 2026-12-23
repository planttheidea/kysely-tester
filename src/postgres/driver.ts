import { createRequire } from 'node:module';

type Pg = typeof import('pg');

const requireCjs = createRequire(import.meta.url);

let cachedPg: Pg | null = null;

/**
 * Loads `pg` the first time a server is contacted, rather than when this module
 * is evaluated.
 *
 * `pg` is an optional peer, and a static `import` is hoisted — so it would run
 * on any import of this package, and a consumer who only uses pglite or sqlite
 * would have to install a driver nothing in their suite calls.
 */
export function loadPg(): Pg {
  if (cachedPg) {
    return cachedPg;
  }

  try {
    cachedPg = requireCjs('pg') as Pg;
  } catch (error) {
    throw new Error(
      '`pg` has to be installed to lease a Postgres database. It is an optional peer dependency of this package, so it is not installed for you.',
      { cause: error },
    );
  }

  return cachedPg;
}
