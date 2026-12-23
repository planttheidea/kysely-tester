import { createVitestConfig } from '@planttheidea/build-tools';

const HELPERS = './__tests__/__helpers__';

/** Tests that lease from the shared pglite pool, or import the built package. */
const PGLITE_TESTS = '**/__tests__/{introspection,pgliteDriver,pool,publicApi}.test.ts';
/** Tests that need a real Postgres server. */
const POSTGRES_TESTS = '**/__tests__/{postgresGlobalSetup,postgresLease}.test.ts';

const root = createVitestConfig({ react: false, source: 'src' });

// Coverage is only read from the root config, so it stays out of the projects.
const { coverage: _coverage, ...defaults } = root.test ?? {};

// Spread rather than inherited with `extends`, which concatenates arrays: every
// project would get the root's `include` on top of its own.
const shared = {
  ...defaults,
  environment: 'node',
  globals: true,
  setupFiles: [`${HELPERS}/setup.ts`],
  testTimeout: 30_000,
};

/**
 * Split by what a test needs running, since vitest only runs the global setups
 * of projects with a file in the run. The root must not name any: vitest runs
 * the root's every time, whichever files were asked for.
 */
export default createVitestConfig({
  react: false,
  source: 'src',
  overrides: {
    test: {
      projects: [
        {
          test: {
            ...shared,
            // The package's own pglite tests lease from the same pool a consumer
            // uses, pointed at two throwaway migrations.
            globalSetup: [`${HELPERS}/buildSetup.ts`, `${HELPERS}/globalSetup.ts`],
            include: [PGLITE_TESTS],
            name: 'pglite',
          },
        },
        {
          test: {
            ...shared,
            // Leases from a server the second one starts, unless
            // `TEST_POSTGRES_URL` names one that is already running.
            globalSetup: [`${HELPERS}/buildSetup.ts`, `${HELPERS}/postgresGlobalSetup.ts`],
            include: [POSTGRES_TESTS],
            name: 'postgres',
          },
        },
        {
          test: {
            ...shared,
            // Everything else, so a new test file runs without being listed.
            exclude: [...(defaults.exclude ?? []), PGLITE_TESTS, POSTGRES_TESTS],
            name: 'plain',
          },
        },
      ],
    },
  },
});
