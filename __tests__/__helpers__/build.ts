import { join } from 'node:path';
import { execa } from 'execa';

const BUILT_VARIABLE = 'TEST_DIST_BUILT';
const PACKAGE_ROOT = join(import.meta.dirname, '..', '..');

// On `globalThis` because each vitest project evaluates its global setups in its
// own module graph, so a module variable would build once per project instead.
const cache = globalThis as { __kyselyTesterBuild?: Promise<void> };

/**
 * Builds `dist` from the current source, once per vitest process.
 *
 * Some tests run the built package, and a stale build would have them testing
 * the previous change. `TEST_DIST_BUILT=1` skips it, for a caller that has just
 * run the build itself.
 */
export async function buildPackage(): Promise<void> {
  if (process.env[BUILT_VARIABLE] === '1') {
    return;
  }

  cache.__kyselyTesterBuild ??= runBuild();

  await cache.__kyselyTesterBuild;
}

async function runBuild(): Promise<void> {
  await execa('npm', ['run', 'build:dist'], { cwd: PACKAGE_ROOT });
}
